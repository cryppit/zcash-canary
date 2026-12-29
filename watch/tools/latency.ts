// Step 1 of the watcher plan: record when each public lightwalletd server first shows a transaction in its mempool and
// when it first shows the block that confirms it. Read-only: GetMempoolStream, GetLatestBlock and GetBlockRange.
// Writes JSONL to data/latency-<start>.jsonl (txids stay local; nothing is published). Usage:
//   node tools/latency.ts [minutes] [host ...]
import http2 from 'node:http2';
import fs from 'node:fs';
import { call, frame, getLatestHeight, parseRawTransaction } from '../../src/lightwalletd.ts';
import { txidOf } from '../../src/signatures.ts';
import { all, bytes, decode, fieldBytes, fieldVarint, message, num } from '../../src/proto.ts';
import { FrameReader } from '../src/frames.ts';

const SERVICE = '/cash.z.wallet.sdk.rpc.CompactTxStreamer/';
const args = process.argv.slice(2);
const minutes = Number(args[0] ?? 60);
const hosts = args.length > 1 ? args.slice(1) : ['zec.rocks:443', 'lightwalletd.mainnet.cipherscan.app:443'];
const ALL_POOLS = [1, 2, 3, 4, 5]; // TRANSPARENT, SAPLING, ORCHARD, IRONWOOD, PQ_TRANSPARENT
const out = fs.createWriteStream(new URL(`../data/latency-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`, import.meta.url));
const log = (o: object) => out.write(JSON.stringify(o) + '\n');
const until = Date.now() + minutes * 60_000;
let stopping = false;

const displayTxid = (b: Uint8Array) => Buffer.from(b).reverse().toString('hex');
const rangeAllPools = (s: number, e: number) =>
  message(fieldBytes(1, fieldVarint(1, s)), fieldBytes(2, fieldVarint(1, e)), ...ALL_POOLS.map((p) => fieldVarint(3, p)));

/** Holds GetMempoolStream open (the server ends it at each new block) and stamps every transaction as it arrives. */
async function mempoolLoop(host: string) {
  while (!stopping) {
    const opened = Date.now();
    try {
      await new Promise<void>((resolve, reject) => {
        const c = http2.connect(`https://${host}`);
        c.on('error', reject);
        const req = c.request({ ':method': 'POST', ':path': SERVICE + 'GetMempoolStream', 'content-type': 'application/grpc', te: 'trailers', 'user-agent': 'canary-watch latency (read-only)' });
        const r = new FrameReader();
        req.on('data', (d: Buffer) => {
          const at = Date.now();
          for (const m of r.push(d)) {
            const { hex } = parseRawTransaction(m);
            let txid: string; try { txid = txidOf(hex); } catch (e) { log({ t: 'unreadable', host, at, err: (e as Error).message }); continue; }
            log({ t: 'mempool', host, txid, at, bytes: hex.length / 2, v: parseInt(hex.slice(0, 2), 16) });
          }
        });
        req.on('error', reject);
        req.on('close', () => { c.close(); resolve(); });
        const stop = setInterval(() => { if (stopping) { req.close(); clearInterval(stop); } }, 1000);
        req.on('close', () => clearInterval(stop));
        req.end(frame(new Uint8Array()));
      });
      log({ t: 'stream-end', host, opened, at: Date.now() });
    } catch (e) {
      log({ t: 'error', host, where: 'mempool', at: Date.now(), err: (e as Error).message });
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

/** Polls the tip every 2 s; on a new height, fetches the blocks with every pool's transactions and stamps them. */
async function blockLoop(host: string) {
  let last = 0;
  while (!stopping) {
    try {
      const tip = await getLatestHeight(host);
      const seenAt = Date.now();
      if (last === 0) last = tip;
      else if (tip > last) {
        const r = await call(host, 'GetBlockRange', rangeAllPools(last + 1, tip), { timeoutMs: 60_000 });
        for (const b of r.msgs) {
          const m = decode(b);
          log({ t: 'block', host, height: Number(num(m, 2)), hash: displayTxid(bytes(m, 3)), time: Number(num(m, 5)), seenAt,
                txids: all(m, 7).map((tx) => displayTxid(bytes(decode(tx), 2))) });
        }
        last = tip;
      }
    } catch (e) { log({ t: 'error', host, where: 'blocks', at: Date.now(), err: (e as Error).message }); }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

log({ t: 'start', at: Date.now(), hosts, minutes });
const loops = hosts.flatMap((h) => [mempoolLoop(h), blockLoop(h)]);
setTimeout(() => { stopping = true; }, Math.max(0, until - Date.now()));
await Promise.all(loops);
log({ t: 'stop', at: Date.now() });
out.end();
process.exit(0);
