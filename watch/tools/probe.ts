// Read-only check of candidate lightwalletd servers for the five calls Canary Watch needs. Every server is compared
// with the first (the reference). The per-address calls use one large address from the public rich list, so no private watch list is
// revealed. Usage: node tools/probe.ts [host ...]
import { call, closeAll, getLatestHeight, getLightdInfo, getTransaction } from '../../src/lightwalletd.ts';
import { all, bytes, decode, fieldBytes, fieldVarint, message, num } from '../../src/proto.ts';

const hosts = process.argv.slice(2).length ? process.argv.slice(2)
  : ['zec.rocks:443', 'lightwalletd.mainnet.cipherscan.app:443', 'zec-node.cakewallet.com:443', 'na.fastz.cash:443', 'eu.fastz.cash:443', 'shield.fastz.cash:443'];
const ADDR = 't1gsBrGZGMyDGZw2icGnMpVBuEGVWip5kH8';
const hex = (b: Uint8Array) => Buffer.from(b).reverse().toString('hex');
const rangeAll = (s: number, e: number) => message(fieldBytes(1, fieldVarint(1, s)), fieldBytes(2, fieldVarint(1, e)), ...[1, 2, 3, 4, 5].map((p) => fieldVarint(3, p)));
const ms = async <T,>(f: () => Promise<T>): Promise<[T | Error, number]> => { const t = Date.now(); try { return [await f(), Date.now() - t]; } catch (e) { return [e as Error, Date.now() - t]; } };
const show = (r: unknown) => (r instanceof Error ? `ERROR ${r.message.slice(0, 140)}` : r);

const ref = hosts[0];
const tip = await getLatestHeight(ref);
const lo = tip - 8, hi = tip - 3; // settled blocks every server should have
const refBlocks = (await call(ref, 'GetBlockRange', rangeAll(lo, hi), { timeoutMs: 60_000 })).msgs.map((b) => { const m = decode(b); return { h: Number(num(m, 2)), hash: hex(bytes(m, 3)), txids: all(m, 7).map((t) => hex(bytes(decode(t), 2))) }; });
const sampleTx = refBlocks.flatMap((b) => b.txids.slice(1))[0];
const utxoReq = message(fieldBytes(1, new TextEncoder().encode(ADDR)), fieldVarint(2, 0));
const txidsReq = message(fieldBytes(1, new TextEncoder().encode(ADDR)), fieldBytes(2, message(fieldBytes(1, fieldVarint(1, 3_600_000)), fieldBytes(2, fieldVarint(1, hi)))));
const refUtxo = (await call(ref, 'GetAddressUtxosStream', utxoReq, { timeoutMs: 120_000 })).msgs.map((m) => num(decode(m), 4)).reduce((a, b) => a + b, 0n);
const refTxids = (await call(ref, 'GetTaddressTxids', txidsReq, { timeoutMs: 60_000 })).msgs.length;
const refTx = (await getTransaction(ref, sampleTx)).hex;
console.log(`reference ${ref}: tip ${tip}, blocks ${lo}-${hi} (${refBlocks.map((b) => b.txids.length).join('/')} txs), sample tx ${sampleTx.slice(0, 16)}…, ${ADDR} utxo sum ${refUtxo} zat, ${refTxids} txids since 3,600,000`);

const out: Record<string, unknown>[] = [];
for (const h of hosts) {
  const row: Record<string, unknown> = { host: h };
  const [info, tInfo] = await ms(() => getLightdInfo(h));
  row.info = info instanceof Error ? show(info) : `${info.vendor} ${info.version} h=${info.blockHeight} pq=${info.pqCompactSupport} (${tInfo} ms)`;
  const [tipH] = await ms(() => getLatestHeight(h)); row.tipDelta = tipH instanceof Error ? show(tipH) : tipH - tip;
  const [blocks, tB] = await ms(async () => (await call(h, 'GetBlockRange', rangeAll(lo, hi), { timeoutMs: 60_000 })).msgs.map((b) => { const m = decode(b); return { h: Number(num(m, 2)), hash: hex(bytes(m, 3)), txids: all(m, 7).map((t) => hex(bytes(decode(t), 2))) }; }));
  row.blockRange = blocks instanceof Error ? show(blocks)
    : (blocks.length === refBlocks.length && blocks.every((b, i) => b.hash === refBlocks[i].hash && b.txids.join() === refBlocks[i].txids.join()) ? `same ${blocks.length} blocks, hashes + txids (${tB} ms)` : `DIFFERENT: ${blocks.map((b) => `${b.h}:${b.txids.length}`).join(' ')}`);
  const [tx, tT] = await ms(async () => (await getTransaction(h, sampleTx)).hex); row.getTransaction = tx instanceof Error ? show(tx) : (tx === refTx ? `same bytes (${tT} ms)` : 'DIFFERENT bytes');
  const [tids, tI] = await ms(async () => (await call(h, 'GetTaddressTxids', txidsReq, { timeoutMs: 60_000 })).msgs.length); row.taddressTxids = tids instanceof Error ? show(tids) : (tids === refTxids ? `same ${tids} (${tI} ms)` : `DIFFERENT ${tids} vs ${refTxids}`);
  const [u, tU] = await ms(async () => (await call(h, 'GetAddressUtxosStream', utxoReq, { timeoutMs: 120_000 })).msgs.map((m) => num(decode(m), 4)).reduce((a, b) => a + b, 0n));
  row.addressUtxos = u instanceof Error ? show(u) : (u === refUtxo ? `same sum (${tU} ms)` : `DIFFERENT ${u} vs ${refUtxo}`);
  const [mp] = await ms(async () => { const r = await call(h, 'GetMempoolStream', new Uint8Array(), { maxMs: 12_000, timeoutMs: 30_000 }); return `${r.msgs.length} txs in ${r.cut ? '12 s (stream held open)' : 'a closed stream'}`; });
  row.mempoolStream = show(mp);
  out.push(row);
  console.log(JSON.stringify(row, null, 1));
}
closeAll();
