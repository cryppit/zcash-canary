import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fromHex } from '../oracle/src/bytes.ts';
import { parseCompactBlock, type CompactBlockPq } from '../src/lightwalletd.ts';
import { runOnce, type Source, type RunResult } from '../src/run.ts';
import { keyHealth } from '../oracle/src/bonsai-health.ts';
import { signaturesFromFixture } from '../oracle/tools/bonsai-health.ts';
import { emptyState, summarize } from '../src/keystate.ts';

const rec = JSON.parse(readFileSync(new URL('./data/zecrocks-3685000-3685028.json', import.meta.url), 'utf8')) as { blocks: string[] };
const fixtureUrl = new URL('../oracle/vectors/mainnet_nu8.json', import.meta.url);
const nu8 = JSON.parse(readFileSync(fixtureUrl, 'utf8')) as { transactions: { txid: string; hex: string }[]; prevouts: { txid: string; hex: string }[] };
const BLOCKS = rec.blocks.map((h) => parseCompactBlock(fromHex(h)));
const RAW = new Map(nu8.prevouts.concat(nu8.transactions).map((x) => [x.txid, x.hex]));
const NOW = '2026-12-24T12:00:00.000Z';

function fake(opts: { tip?: number; blocks?: CompactBlockPq[]; mempool?: string[]; dropHeights?: number[]; calls?: string[] } = {}): Source {
  const blocks = opts.blocks ?? BLOCKS; const tip = opts.tip ?? blocks[blocks.length - 1].height;
  return {
    name: 'fake',
    async latestHeight() { return tip; },
    async blockRangePq(s, e) { opts.calls?.push(`range ${s}-${e}`); return blocks.filter((b) => b.height >= s && b.height <= e && !opts.dropHeights?.includes(b.height)); },
    async transaction(txid) { opts.calls?.push(`tx ${txid.slice(0, 8)}`); const h = RAW.get(txid); if (!h) throw new Error(`not found ${txid}`); return h; },
    async mempool() { return { txs: opts.mempool ?? [], cut: true }; },
  };
}
const flatKeys = (r: RunResult) => summarize(r.saved.keys);

test('a first run from NU8 activation finds every Bonsai signature of the recorded blocks, the same as the oracle', async () => {
  const r = await runOnce(null, fake(), { start: 3_685_000, now: NOW });
  const oracle = keyHealth(signaturesFromFixture(fixtureUrl));
  assert.equal(r.status.scannedTo, 3_685_028);
  assert.equal(r.status.blocks.signatures, oracle.reduce((a, k) => a + k.signatures, 0));
  assert.deepEqual(flatKeys(r).map((k) => [k.publicKey, k.signatures]), oracle.map((k) => [k.publicKey, k.signatures]));
  assert.equal(r.status.verdict, 'clean');
  assert.deepEqual(r.status.unchecked, []);
});

test('the next run starts after the last block, rescans the last few for reorgs, and counts nothing twice', async () => {
  const first = await runOnce(null, fake({ tip: 3_685_020, blocks: BLOCKS.filter((b) => b.height <= 3_685_020) }), { start: 3_685_000, now: NOW });
  const calls: string[] = [];
  const second = await runOnce(JSON.parse(JSON.stringify(first.saved)), fake({ calls }), { start: 3_685_000, now: NOW, reorgDepth: 5 });
  assert.ok(calls.includes('range 3685016-3685028'), calls.join(','));
  const once = await runOnce(null, fake(), { start: 3_685_000, now: NOW });
  assert.deepEqual(flatKeys(second), flatKeys(once));
  assert.equal(second.status.blocks.signatures, once.status.blocks.signatures);
});

test('a block range with a missing block does not move scannedTo and says why', async () => {
  const { status } = await runOnce(null, fake({ dropHeights: [3_685_010] }), { start: 3_685_000, now: NOW });
  assert.equal(status.verdict, 'error');
  assert.equal(status.scannedTo, 3_684_999);
  assert.match(status.errors.join(' '), /3685010/);
});

test('a mempool transaction is checked against everything seen so far but not stored', async () => {
  const pq = nu8.transactions.filter((t) => t.hex.startsWith('07000080')).slice(0, 2);
  const blocksWithout = BLOCKS.map((b) => ({ ...b, txs: b.txs.filter((t) => !pq.some((p) => p.txid === t.txid)) }));
  const { status, saved } = await runOnce(null, fake({ blocks: blocksWithout, mempool: pq.map((p) => p.hex) }), { start: 3_685_000, now: NOW });
  assert.equal(status.mempool.pqTxs, 2, JSON.stringify(status.mempool));
  assert.ok(status.mempool.signatures >= 2);
  assert.equal(status.verdict, 'clean');
  const stored = summarize(saved.keys).reduce((a, k) => a + k.signatures, 0);
  assert.equal(stored, status.blocks.signatures, 'mempool signatures are not stored');
});

test('the public status names no flagged key or transaction', async () => {
  const { status } = await runOnce(null, fake(), { start: 3_685_000, now: NOW });
  const pub = JSON.stringify(status);
  assert.doesNotMatch(pub, /[0-9a-f]{40,}/, 'no txids, keys or hashes in the public status');
  assert.deepEqual(Object.keys(status.flagged).sort(), ['keys', 'nonCanonical', 'signedTwice']);
});

test('a server that is behind the previous run is refused instead of rolling scannedTo back', async () => {
  const first = await runOnce(null, fake(), { start: 3_685_000, now: NOW });
  const r = await runOnce(first.saved, fake({ tip: 3_685_010 }), { start: 3_685_000, now: NOW });
  assert.equal(r.status.verdict, 'error');
  assert.equal(r.status.scannedTo, first.status.scannedTo);
  assert.deepEqual(summarize(r.saved.keys), summarize(first.saved.keys));
});

test('emptyState is what a first run starts from', () => assert.deepEqual(emptyState().keys, {}));

test('a flagged key turns the verdict to flagged, outranks an error, and is still not named', async () => {
  const { addSignatures } = await import('../src/keystate.ts');
  const KAT = JSON.parse(readFileSync(new URL('../oracle/vectors/bonsai_kat.json', import.meta.url), 'utf8')) as { cases: Array<{ name: string; public_key: string; message: string; context: string; signature: string }> };
  const pair = KAT.cases.filter((c) => c.name === '32-byte-message' || c.name === 'second-counter-in-layer-0')
    .map((c, index) => ({ txid: 'cd'.repeat(32), index, record: { publicKey: fromHex(c.public_key), message: fromHex(c.message), context: fromHex(c.context), signature: fromHex(c.signature) } }));
  const base = (await runOnce(null, fake(), { start: 3_685_000, now: NOW })).saved;
  const seeded = { ...base, keys: addSignatures(base.keys, pair).state };
  const r = await runOnce(seeded, fake({ dropHeights: [3_685_027] }), { start: 3_685_000, now: NOW, reorgDepth: 5 });
  assert.equal(r.status.verdict, 'flagged');
  assert.ok(r.status.errors.length > 0, 'the error is still listed');
  assert.deepEqual(r.status.flagged, { keys: 1, nonCanonical: r.status.flagged.nonCanonical, signedTwice: 1 });
  assert.doesNotMatch(JSON.stringify(r.status), /[0-9a-f]{40,}/);
});

test('a server that returns other bytes for a txid is caught, the block is not counted, and no txid is published', async () => {
  const pqTx = nu8.transactions.find((t) => t.hex.startsWith('07000080'))!;
  const other = nu8.transactions.find((t) => t.hex.startsWith('07000080') && t.txid !== pqTx.txid)!;
  const src = fake();
  const lying: Source = { ...src, async transaction(txid) { return txid === pqTx.txid ? other.hex : src.transaction(txid); } };
  const { status } = await runOnce(null, lying, { start: 3_685_000, now: NOW });
  assert.equal(status.verdict, 'error');
  assert.equal(status.scannedTo, 3_684_999);
  assert.match(status.errors.join(' '), /did not match/);
  assert.doesNotMatch(JSON.stringify(status), /[0-9a-f]{40,}/);
});

test('an error message that carries a txid or key is scrubbed before it reaches the public status', async () => {
  const src = fake();
  const failing: Source = { ...src, async transaction(txid) { throw new Error(`GetTransaction ${txid} failed on every server`); } };
  const { status } = await runOnce(null, failing, { start: 3_685_000, now: NOW });
  assert.equal(status.verdict, 'error');
  assert.ok(status.errors.length > 0);
  assert.doesNotMatch(JSON.stringify(status), /[0-9a-f]{40,}/);
});

test('a failure that persists is dated from its first run, and a clean run clears it', async () => {
  const bad = fake({ dropHeights: [3_685_010] });
  const r1 = await runOnce(null, bad, { start: 3_685_000, now: '2026-12-24T10:00:00.000Z' });
  const r2 = await runOnce(r1.saved, bad, { start: 3_685_000, now: '2026-12-24T12:00:00.000Z' });
  assert.equal(r2.status.failingSince, '2026-12-24T10:00:00.000Z');
  const r3 = await runOnce(r2.saved, fake(), { start: 3_685_000, now: '2026-12-24T12:15:00.000Z' });
  assert.equal(r3.status.verdict, 'clean');
  assert.equal(r3.status.failingSince, null);
});

test('progress is saved after every chunk, so a long rebuild that is cut off keeps what it did', async () => {
  const saves: number[] = [];
  await runOnce(null, fake(), { start: 3_685_000, now: NOW, chunk: 10, onCheckpoint: (s) => { saves.push(s.scannedTo); } });
  assert.deepEqual(saves, [3_685_009, 3_685_019, 3_685_028]);
});

test('a run that reaches its time limit stops between chunks and says the next run continues', async () => {
  const { status, saved } = await runOnce(null, fake(), { start: 3_685_000, now: NOW, chunk: 10, deadline: 0 });
  assert.equal(saved.scannedTo, 3_684_999);
  assert.equal(status.verdict, 'error');
  assert.match(status.errors.join(' '), /time limit/);
});

test('mempool transactions with PQ inputs are kept in the private state, so a mempool-only finding can be reproduced', async () => {
  const pq = nu8.transactions.filter((t) => t.hex.startsWith('07000080')).slice(0, 2);
  const blocksWithout = BLOCKS.map((b) => ({ ...b, txs: b.txs.filter((t) => !pq.some((p) => p.txid === t.txid)) }));
  const { status, saved } = await runOnce(null, fake({ blocks: blocksWithout, mempool: pq.map((p) => p.hex) }), { start: 3_685_000, now: NOW });
  assert.equal(status.mempool.pqTxs, 2);
  assert.deepEqual(saved.mempool.map((m) => m.txid).sort(), pq.map((p) => p.txid).sort());
  assert.ok(saved.mempool.every((m) => m.seenAt === NOW && m.hex.length > 0));
});

test('a mempool transaction already mined is not counted again', async () => {
  const pq = nu8.transactions.filter((t) => t.hex.startsWith('07000080')).slice(0, 2);
  const { status } = await runOnce(null, fake({ mempool: pq.map((p) => p.hex) }), { start: 3_685_000, now: NOW });
  assert.equal(status.mempool.pqTxs, 2);
  assert.equal(status.mempool.signatures, 0, 'its signatures were already seen in the blocks');
});
