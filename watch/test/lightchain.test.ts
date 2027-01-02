import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressUtxosRequest, parseAddressUtxos } from '../src/lightchain.ts';
import { decode, all, num, str, fieldBytes, fieldVarint, message } from '../../src/proto.ts';

const enc = (s: string) => new TextEncoder().encode(s);
// One reply as zec.rocks (lightwalletd) and eu.fastz.cash (Ztreamer) sent it on 30 Dec 2026: the txid is in protocol
// (reversed) byte order; checked against GetTransaction, whose output at that index pays the address the same value.
const reply = (txidDisplay: string, index: number, value: bigint, height: number, address: string) => message(
  fieldBytes(1, Uint8Array.from(Buffer.from(txidDisplay, 'hex').reverse())), fieldVarint(2, index), fieldBytes(3, Uint8Array.from([0x76, 0xa9])),
  fieldVarint(4, value), fieldVarint(5, height), fieldBytes(6, enc(address)));

test('GetAddressUtxos replies become coins with the txid in display order', () => {
  const t = '959d9f744a21f679' + '00'.repeat(24);
  const list = message(fieldBytes(1, reply(t, 1, 35_747_829_410_000n, 3_687_281, 't1A')), fieldBytes(1, reply('ab'.repeat(32), 0, 1_000_000n, 3_690_212, 't1B')));
  assert.deepEqual(parseAddressUtxos(list), [
    { txid: t, index: 1, address: 't1A', value: 35_747_829_410_000n, height: 3_687_281 },
    { txid: 'ab'.repeat(32), index: 0, address: 't1B', value: 1_000_000n, height: 3_690_212 },
  ]);
  assert.deepEqual(parseAddressUtxos(new Uint8Array()), []);
});

test('the request names every address once, from height 1, with a cap on the reply', () => {
  const m = decode(addressUtxosRequest(['t1A', 't1B'], 5_000));
  assert.deepEqual(all(m, 1).map((b) => new TextDecoder().decode(b)), ['t1A', 't1B']);
  assert.equal(num(m, 2), 1n);
  assert.equal(num(m, 3), 5_000n);
  assert.equal(str(m, 1), 't1A');
});

// addressHistory: GetTaddressTxids as a stream that the watcher can stop at its caps. Served here by a local plain
// HTTP/2 server (a host given as http://host:port), so no network is used.
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { lightChain, streamCall } from '../src/lightchain.ts';
import { frame } from '../../src/lightwalletd.ts';

type Reply = (s: http2.ServerHttp2Stream, body: Buffer) => void;
// Every server answers GetLatestBlock with `tip` (the history is read only from one that has reached the height asked).
async function serve(reply: Reply, o: { tip?: number } = {}): Promise<{ host: string; bodies: Buffer[]; closed: () => number; stop: () => Promise<void> }> {
  const bodies: Buffer[] = []; let closed = 0;
  const server = http2.createServer();
  server.on('stream', (s, headers) => {
    if (String(headers[':path']).endsWith('/GetLatestBlock')) { s.on('data', () => {}); s.on('end', () => okStream([message(fieldVarint(1, o.tip ?? 10_000_000))])(s, Buffer.alloc(0))); return; }
    const chunks: Buffer[] = [];
    s.on('data', (d: Buffer) => chunks.push(d));
    s.on('close', () => { closed++; });
    s.on('end', () => { const b = Buffer.concat(chunks); bodies.push(b); reply(s, b); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { host, bodies, closed: () => closed, stop: () => new Promise((r) => { server.close(() => r()); for (const x of [server]) x.unref(); }) };
}
const rawTx = (hex: string, height: number) => message(fieldBytes(1, Uint8Array.from(Buffer.from(hex, 'hex'))), fieldVarint(2, height));
const okStream = (msgs: Uint8Array[], o: { end?: boolean } = {}): Reply => (s) => {
  s.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
  s.on('wantTrailers', () => s.sendTrailers({ 'grpc-status': '0' }));
  for (const m of msgs) s.write(frame(m));
  if (o.end !== false) s.end();
};
const collect = async <T>(it: AsyncIterable<T>) => { const out: T[] = []; for await (const x of it) out.push(x); return out; };

test('addressHistory streams the address\'s transactions with their heights, asking for the range it was given', async () => {
  const srv = await serve(okStream([rawTx('aa01', 10), rawTx('bb02', 12), rawTx('cc03', 12)]));
  try {
    const got = await collect(lightChain([srv.host]).addressHistory!('t1A', 1, 99));
    assert.deepEqual(got, [{ height: 10, hex: 'aa01' }, { height: 12, hex: 'bb02' }, { height: 12, hex: 'cc03' }]);
    const req = decode(new Uint8Array(srv.bodies[0].subarray(5)));
    assert.equal(str(req, 1), 't1A');
    const range = decode(all(req, 2)[0]);
    assert.deepEqual([num(decode(all(range, 1)[0]), 1), num(decode(all(range, 2)[0]), 1)], [1n, 99n]);
  } finally { await srv.stop(); }
});

test('a server that refuses before sending anything is skipped for the next one; all refusing is an error', async () => {
  const down = await serve((s) => s.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '14', 'grpc-message': 'unavailable' }, { endStream: true }));
  const up = await serve(okStream([rawTx('aa01', 10)]));
  try {
    assert.deepEqual(await collect(lightChain([down.host, up.host]).addressHistory!('t1A', 1, 99)), [{ height: 10, hex: 'aa01' }]);
    await assert.rejects(collect(lightChain([down.host]).addressHistory!('t1A', 1, 99)), /status 14/);
  } finally { await Promise.all([down.stop(), up.stop()]); }
});

// zec.rocks ends every call after 30 s with "context deadline exceeded" (measured 2 Jan 2027: 3,658 of a 13,500-transaction
// history), so a cut stream is asked again from the last height it delivered, without repeating that block's transactions.
const startOf = (body: Buffer) => Number(num(decode(all(decode(all(decode(new Uint8Array(body.subarray(5))), 2)[0]), 1)[0]), 1));
const cutAfter = (msgs: Uint8Array[]): Reply => (s) => { s.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
  s.on('wantTrailers', () => s.sendTrailers({ 'grpc-status': '4', 'grpc-message': 'context deadline exceeded' })); for (const m of msgs) s.write(frame(m)); s.end(); };

test('a stream cut part way is resumed from the last height it delivered, skipping what it already gave', async () => {
  const pieces: Record<number, Reply> = {
    1: cutAfter([rawTx('aa01', 10), rawTx('bb02', 12)]),
    12: cutAfter([rawTx('bb02', 12), rawTx('cc03', 12), rawTx('dd04', 15)]),
    15: okStream([rawTx('dd04', 15), rawTx('ee05', 20)]),
  };
  const srv = await serve((s, body) => pieces[startOf(body)](s, body));
  try {
    const got = await collect(lightChain([srv.host]).addressHistory!('t1A', 1, 99));
    assert.deepEqual(got.map((t) => t.hex), ['aa01', 'bb02', 'cc03', 'dd04', 'ee05']);
    assert.deepEqual(srv.bodies.map(startOf), [1, 12, 15]);
  } finally { await srv.stop(); }
});

test('a resumed call that brings nothing new moves to the next server; with none left it is an error', async () => {
  const stuck = await serve((s, body) => (startOf(body) === 1 ? cutAfter([rawTx('aa01', 10)]) : cutAfter([rawTx('aa01', 10)]))(s, body));
  const next = await serve(okStream([rawTx('aa01', 10), rawTx('bb02', 11)]));
  try {
    assert.deepEqual((await collect(lightChain([stuck.host, next.host]).addressHistory!('t1A', 1, 99))).map((t) => t.hex), ['aa01', 'bb02']);
    assert.deepEqual(next.bodies.map(startOf), [10]);
    const seen: string[] = [];
    await assert.rejects(async () => { for await (const x of lightChain([stuck.host]).addressHistory!('t1A', 1, 99)) seen.push(x.hex); }, /status 4/);
    assert.deepEqual(seen, ['aa01']); // delivered before the failure; the caller decides it is not a full history
  } finally { await Promise.all([stuck.stop(), next.stop()]); }
});

test('stopping early closes the stream at once, even while the server is still sending', async () => {
  const srv = await serve(okStream([rawTx('aa01', 10), rawTx('bb02', 11)], { end: false })); // never ends by itself
  try {
    const it = streamCall(srv.host, 'GetTaddressTxids', new Uint8Array(), { timeoutMs: 10_000 });
    assert.equal((await it.next()).done, false);
    await it.return!();
    assert.equal((await it.next()).done, true);
    for (let i = 0; i < 50 && srv.closed() === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(srv.closed(), 1);
  } finally { await srv.stop(); }
});

test('a reader slower than the server pauses the stream and still gets every message, in order', async () => {
  const many = Array.from({ length: 5_000 }, (_, i) => rawTx(i.toString(16).padStart(4, '0'), 10 + i));
  const srv = await serve(okStream(many));
  try {
    let n = 0, ok = true;
    for await (const t of lightChain([srv.host]).addressHistory!('t1A', 1, 99_999)) {
      if (t.height !== 10 + n) ok = false;
      if (++n % 500 === 0) await new Promise((r) => setTimeout(r, 5));
    }
    assert.deepEqual([n, ok], [5_000, true]);
  } finally { await srv.stop(); }
});

test('the history is read only from a server whose tip has reached the last height asked; with none, it fails', async () => {
  const behind = await serve(okStream([rawTx('aa01', 10)]), { tip: 98 });
  const level = await serve(okStream([rawTx('aa01', 10), rawTx('bb02', 99)]), { tip: 99 });
  try {
    assert.deepEqual((await collect(lightChain([behind.host, level.host]).addressHistory!('t1A', 1, 99))).map((t) => t.hex), ['aa01', 'bb02']);
    assert.equal(behind.bodies.length, 0); // its history was never asked for
    await assert.rejects(collect(lightChain([behind.host]).addressHistory!('t1A', 1, 99)), /tip 98 is below 99/);
  } finally { await Promise.all([behind.stop(), level.stop()]); }
});
