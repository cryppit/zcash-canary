// The Chain port over public lightwalletd servers, with failover. Shared by the live watcher and the backtest.
import http2 from 'node:http2';
import { call, displayTxid, frame, getLatestHeight, getTransaction, GrpcError, parseRawTransaction } from '../../src/lightwalletd.ts';
import { all, bytes, decode, fieldBytes, fieldVarint, message, num, str } from '../../src/proto.ts';
import { FrameReader } from './frames.ts';
import { PULL_MAX, WHALE_HISTORY_MAX_MS, type Chain, type HistoryTx, type PulledUtxo } from './watcher.ts';

// Three operators and two server programs (probe of 28 Dec 2026, tools/probe.ts: all five calls identical):
// zec.rocks (ECC lightwalletd), Cake Wallet (ECC lightwalletd), Zcash Labs' fastz.cash (Ztreamer). ZecBlock's server
// (Ztreamer) is a fallback for lookups only.
export const DEFAULT_HOSTS = ['zec.rocks:443', 'zec-node.cakewallet.com:443', 'eu.fastz.cash:443'];
export const FALLBACK_HOSTS = ['lightwalletd.mainnet.cipherscan.app:443'];

export async function anyHost<T>(hosts: string[], f: (h: string) => Promise<T>): Promise<T> {
  let last: unknown;
  for (const h of hosts) { try { return await f(h); } catch (e) { last = e; } }
  throw last;
}

/** GetAddressUtxosArg: addresses (1, repeated), startHeight (2), maxEntries (3). */
export const addressUtxosRequest = (addresses: string[], max: number) =>
  message(...addresses.map((a) => fieldBytes(1, new TextEncoder().encode(a))), fieldVarint(2, 1), fieldVarint(3, max));

/** GetAddressUtxosReplyList: each reply is txid (1, protocol byte order), index (2), script (3), valueZat (4), height (5),
 * address (6). Byte order checked live on 30 Dec 2026 against GetTransaction on lightwalletd and Ztreamer. */
export function parseAddressUtxos(list: Uint8Array): PulledUtxo[] {
  return all(decode(list), 1).map(decode).map((u) => ({
    txid: displayTxid(bytes(u, 1)), index: Number(num(u, 2)), address: str(u, 6), value: num(u, 4), height: Number(num(u, 5)) }));
}

const STREAM_AHEAD = 2_000; // messages a stream may hold unread before it pauses the server
/** One server-streaming call whose messages come out as they arrive, and which return() closes at once (call() buffers
 * a whole reply, which a long address history would hold in memory). Its own connection, so closing it touches nothing
 * else. A reply that ends without grpc-status 0 throws after the messages before it. */
export function streamCall(host: string, method: string, body: Uint8Array, o: { timeoutMs: number }): AsyncIterableIterator<Uint8Array> {
  const queue: Uint8Array[] = [];
  let head = 0, over = false, failure: unknown, status: string | undefined, detail = '';
  let wake: (() => void) | undefined;
  const poke = () => { const f = wake; wake = undefined; f?.(); };
  const c = http2.connect(host.startsWith('http://') ? host : `https://${host}`);
  const req = c.request({ ':method': 'POST', ':path': `/cash.z.wallet.sdk.rpc.CompactTxStreamer/${method}`, 'content-type': 'application/grpc', te: 'trailers',
    'user-agent': 'canary-watch (read-only)' });
  const close = (e?: unknown) => {
    if (e !== undefined && failure === undefined && !over) failure = e;
    over = true;
    if (!req.closed) req.close();
    if (!c.closed) c.close();
    poke();
  };
  c.on('error', (e) => close(e));
  const take = (h: http2.IncomingHttpHeaders) => { if (h['grpc-status'] !== undefined) { status = String(h['grpc-status']); detail = decodeURIComponent(String(h['grpc-message'] ?? '')); } };
  const reader = new FrameReader();
  req.on('response', take); req.on('trailers', take);
  req.on('data', (d: Buffer) => {
    try { queue.push(...reader.push(d)); } catch (e) { close(e); }
    if (queue.length - head > STREAM_AHEAD) req.pause(); // the reader is behind: let the server wait, not the memory grow
    poke();
  });
  req.on('end', () => close(status === '0' ? undefined : new GrpcError(host, method, status ?? 'missing', detail)));
  req.on('close', () => close(over ? undefined : new Error(`${host} ${method}: stream closed early`)));
  req.on('error', (e) => close(e));
  req.setTimeout(o.timeoutMs, () => close(new Error(`${host} ${method}: no data for ${o.timeoutMs} ms`)));
  req.end(frame(body));
  const it: AsyncIterableIterator<Uint8Array> = {
    async next() {
      while (head >= queue.length && !over) await new Promise<void>((r) => { wake = r; });
      if (head < queue.length) {
        const value = queue[head++];
        if (head > 1024) { queue.splice(0, head); head = 0; } // delivered messages are let go
        if (req.isPaused() && queue.length - head <= STREAM_AHEAD / 2) req.resume();
        return { value, done: false };
      }
      if (failure !== undefined) throw failure;
      return { value: undefined, done: true };
    },
    async return() { close(); queue.length = 0; head = 0; return { value: undefined, done: true }; },
    [Symbol.asyncIterator]() { return it; },
  };
  return it;
}

/** A server's tip (GetLatestBlock), over a connection of its own that is closed after. */
async function tipOf(host: string): Promise<number> {
  const it = streamCall(host, 'GetLatestBlock', new Uint8Array(), { timeoutMs: 15_000 });
  try { const r = await it.next(); if (r.done) throw new Error(`${host}: no tip`); return Number(num(decode(r.value), 1)); }
  finally { await it.return?.(); }
}

/** GetTaddressTxids (address 1; range 2: start 1, end 2) as one stream of raw transactions with their heights, read in
 * as many calls as it takes: zec.rocks ends every call after 30 s ("context deadline exceeded"; measured 2 Jan 2027 at
 * 3,658 transactions of a 13,500-transaction history), so a call cut after it brought something new is made again from
 * the last height delivered, on the same server, skipping that block's transactions already given. A call that brings
 * nothing new moves to the next server; with none left the stream fails, after what it delivered (the caller then
 * knows the history is not complete). A server is used only once its tip has reached `to` (the watcher asks up to the
 * block before a mined transaction, or up to the tip for a mempool one). The caller's caps bound how long this goes on. */
export function taddressHistory(hosts: string[], address: string, from: number, to: number): AsyncIterableIterator<HistoryTx> {
  const request = (start: number) => message(fieldBytes(1, new TextEncoder().encode(address)),
    fieldBytes(2, message(fieldBytes(1, fieldVarint(1, start)), fieldBytes(2, fieldVarint(1, to)))));
  let cur: AsyncIterableIterator<Uint8Array> | undefined, i = 0, stopped = false, progressed = false;
  let last = 0, atLast = new Set<string>(); // the last height delivered and its transactions (raw hex)
  let ready = -1; // the host whose tip was checked
  let skip = new Set<string>(), resumedAt = -1; // a resumed call repeats the block at its start height
  const it: AsyncIterableIterator<HistoryTx> = {
    async next() {
      for (;;) {
        if (stopped) return { value: undefined, done: true };
        if (!cur) {
          if (ready !== i) { // a server behind the height asked for would answer with a history that looks complete but isn't
            try { const tip = await tipOf(hosts[i]); if (tip < to) throw new Error(`${hosts[i]}: tip ${tip} is below ${to}`); ready = i; }
            catch (e) { if (++i >= hosts.length) throw e; continue; }
          }
          resumedAt = last > 0 ? last : -1; skip = new Set(atLast); progressed = false;
          cur = streamCall(hosts[i], 'GetTaddressTxids', request(last > 0 ? last : from), { timeoutMs: WHALE_HISTORY_MAX_MS });
        }
        try {
          const r = await cur.next();
          if (r.done) return { value: undefined, done: true };
          const t = parseRawTransaction(r.value), height = Number(t.height);
          if (height === resumedAt && skip.has(t.hex)) continue;
          if (height !== last) { last = height; atLast = new Set(); }
          atLast.add(t.hex); progressed = true;
          return { value: { height, hex: t.hex }, done: false };
        } catch (e) {
          void cur.return?.(); cur = undefined;
          if (!progressed && ++i >= hosts.length) throw e;
        }
      }
    },
    async return() { stopped = true; await cur?.return?.(); return { value: undefined, done: true }; },
    [Symbol.asyncIterator]() { return it; },
  };
  return it;
}

export function lightChain(hosts: string[] = DEFAULT_HOSTS): Chain {
  return {
    getTransaction: (txid) => anyHost(hosts, async (h) => (await getTransaction(h, txid)).hex),
    // GetTaddressTxids streams the address's mined transactions in a height range; one message is enough to know it.
    hasHistoryBefore: (address, height) => anyHost(hosts, async (h) => {
      const range = message(fieldBytes(1, fieldVarint(1, 1)), fieldBytes(2, fieldVarint(1, Math.max(1, height - 1))));
      const r = await call(h, 'GetTaddressTxids', message(fieldBytes(1, new TextEncoder().encode(address)), fieldBytes(2, range)), { maxMs: 6000, timeoutMs: 15_000 });
      if (r.msgs.length) return true;
      if (r.cut) throw new Error(`${h}: no answer on ${address}'s history within 6 s`);
      return false;
    }).catch(() => true), // if no server can say, treat it as known: never call an address fresh without evidence
    // One call for all the addresses; a failure is the watcher's to retry (it keeps reading inputs meanwhile).
    // The server's tip is read first: one behind the watcher is skipped (it would list coins already seen spent).
    getAddressUtxos: (addresses, minHeight) => anyHost(hosts, async (h) => {
      const tip = await getLatestHeight(h);
      if (tip < minHeight) throw new Error(`${h}: tip ${tip} is below ${minHeight}`);
      const r = await call(h, 'GetAddressUtxos', addressUtxosRequest(addresses, PULL_MAX), { timeoutMs: 30_000 });
      return { tip, utxos: parseAddressUtxos(r.msgs[0] ?? new Uint8Array()) };
    }),
    // A whale candidate's whole history; the watcher caps it (count and time) and stops the stream.
    addressHistory: (address, from, to) => taddressHistory(hosts, address, from, to),
  };
}
