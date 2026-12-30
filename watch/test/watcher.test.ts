import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Watcher, type Chain } from '../src/watcher.ts';
import { initState, DEFAULTS, ZEC, type Alert } from '../src/engine.ts';
import type { Parsed } from '../src/txparse.ts';

// Fake transactions: the "hex" is a key into this table, so the watcher's logic is tested without real encodings.
const TX: Record<string, Parsed> = {};
const tx = (txid: string, inputs: Array<[string, number]>, outputs: Array<[string | null, number]>, o: { shieldedOut?: bigint; expiry?: number } = {}): string => {
  TX[txid] = { txid, version: 5, expiryHeight: o.expiry ?? 0,
    inputs: inputs.map(([prevTxid, prevIndex]) => ({ prevTxid, prevIndex, pq: false })),
    outputs: outputs.map(([address, zec], index) => ({ index, pq: false, value: BigInt(zec) * ZEC, script: null, address })),
    shieldedOut: o.shieldedOut ?? 0n, shieldedIn: 0n };
  return txid;
};
const parse = (hex: string) => { const p = TX[hex]; if (!p) throw new Error(`unknown ${hex}`); return p; };

function setup(o: { history?: Set<string>; agree?: number; startHeight?: number } = {}) {
  const engine = initState(DEFAULTS, [
    { address: 'tEX', cluster: 'ex' },
    { address: 'tHOT', cluster: 'hot' },
  ], [
    // A quiet holder, so a new destination is what decides (a busy wallet is judged by the hour, whatever the destination).
    { cluster: 'ex', balance: 100_000n * ZEC, peak30d: 100_000n * ZEC, medianDailyOutflow: 0n, dailyOutflowTxs: 0 },
    { cluster: 'hot', balance: 100_000n * ZEC, peak30d: 100_000n * ZEC, medianDailyOutflow: 50_000n * ZEC, dailyOutflowTxs: 100 },
  ]);
  const calls = { getTransaction: [] as string[], history: [] as string[] };
  const chain: Chain = {
    getTransaction: async (txid) => { calls.getTransaction.push(txid); return txid; },
    hasHistoryBefore: async (address) => { calls.history.push(address); return o.history?.has(address) ?? false; },
  };
  const alerts: Alert[] = [];
  const w = new Watcher({ engine, chain, parse, agree: o.agree ?? 2, startHeight: o.startHeight,
    utxos: [{ txid: 'fund', index: 0, address: 'tEX', value: 100_000n * ZEC }], emit: (a) => alerts.push(a) });
  return { w, alerts, calls };
}

test('the same mempool transaction from both servers gives one alert, and fresh is looked up only for its outputs', async () => {
  const { w, alerts, calls } = setup();
  const h = tx('m1', [['fund', 0]], [['tTHIEF', 2_000], ['tEX', 97_999]]);
  await w.onMempool('a', h, 101);
  await w.onMempool('b', h, 101);
  assert.deepEqual(alerts.map((a) => [a.rule, a.status]), [['first_move', 'mempool']]);
  assert.deepEqual(calls.history, ['tTHIEF']); // the change output to tEX needs no lookup
  assert.deepEqual(w.health().counts, { mempoolTxs: 1, blockTxs: 0, watchedSpends: 1, deposits: 0, freshLookups: 1,
    joined: 0, prevoutLookups: 0, prevoutErrors: 0, prevoutSkipped: 0, pulls: 0, pullErrors: 0, pullsCut: 0, pullsAbandoned: 0 }); // no other inputs: nothing read
});

test('a block confirms only when two servers agree on its hash', async () => {
  const { w, alerts } = setup();
  const h = tx('m2', [['fund', 0]], [['tTHIEF', 2_000], ['tEX', 97_999]]);
  await w.onMempool('a', h, 101);
  await w.onBlock('a', 101, 'H101', ['cb101', 'm2']);
  assert.equal(alerts.length, 1);
  await w.onBlock('b', 101, 'H101x', ['cb101', 'm2']); // disagrees
  assert.equal(alerts.length, 1);
  assert.equal(w.health().disagreements, 1);
  await w.onBlock('c', 101, 'H101', ['cb101', 'm2']);
  assert.deepEqual(alerts.map((a) => [a.rule, a.status]), [['first_move', 'mempool'], ['status', 'confirmed']]);
  assert.equal(w.health().confirmedHeight, 101);
});

test('a transaction first seen in a block is fetched and alerts as confirmed; the coinbase is not fetched', async () => {
  const { w, alerts, calls } = setup();
  tx('b1', [['fund', 0]], [['tTHIEF', 5_000], ['tEX', 94_999]]);
  await w.onBlock('a', 101, 'H', ['cb', 'b1']);
  await w.onBlock('b', 101, 'H', ['cb', 'b1']);
  assert.deepEqual(calls.getTransaction, ['b1']);
  assert.deepEqual(alerts.map((a) => [a.rule, a.status]), [['first_move', 'confirmed']]);
});

test('unrelated transactions cost no lookups and produce nothing', async () => {
  const { w, alerts, calls } = setup();
  await w.onMempool('a', tx('u1', [['other', 3]], [['tX', 10]]), 101);
  assert.deepEqual([alerts, calls.history, calls.getTransaction], [[], [], []]);
});

test('a mempool transaction past its expiry height without being mined is reported dropped', async () => {
  const { w, alerts } = setup();
  await w.onMempool('a', tx('m3', [['fund', 0]], [['tTHIEF', 2_000], ['tEX', 97_999]], { expiry: 102 }), 101);
  for (const h of [101, 102]) { await w.onBlock('a', h, `H${h}`, [`cb${h}`]); await w.onBlock('b', h, `H${h}`, [`cb${h}`]); }
  assert.deepEqual(alerts.map((a) => [a.rule, a.status]), [['first_move', 'mempool'], ['status', 'dropped']]);
});

test('deshield: the landing alerts once; its next hop is not followed', async () => {
  const { w, alerts } = setup({ history: new Set(['tHOT']) });
  await w.onMempool('a', tx('d1', [], [['tLAND', 40_000]], { shieldedOut: 40_001n * ZEC }), 101);
  await w.onMempool('a', tx('d2', [['d1', 0]], [['tHOT', 39_999]]), 102);
  assert.deepEqual(alerts.map((a) => a.rule), ['deshield']);
});

test('a known address is not fresh: a routine-size payment to it stays quiet', async () => {
  const { w, alerts } = setup({ history: new Set(['tSHOP']) });
  await w.onMempool('a', tx('k1', [['fund', 0]], [['tSHOP', 1_200], ['tEX', 98_799]]), 101);
  assert.deepEqual(alerts, []);
});

test('an address first seen within the last day still counts as new: pre-warming it with a tiny deshield does not hide the big one', async () => {
  const engine = initState(DEFAULTS, [{ address: 'tCOLD', cluster: 'cold' }],
    [{ cluster: 'cold', balance: 0n, peak30d: 0n, medianDailyOutflow: 0n, dailyOutflowTxs: 0 }]);
  const firstSeen: Record<string, number> = { tWARM: 4_900 }; // received a 1 ZEC test deshield 100 blocks earlier
  const asked: number[] = [];
  const chain: Chain = { getTransaction: async (t) => t, hasHistoryBefore: async (a, h) => { asked.push(h); return firstSeen[a] !== undefined && firstSeen[a] < h; } };
  const alerts: Alert[] = [];
  const w = new Watcher({ engine, chain, parse, agree: 1, utxos: [], emit: (a) => alerts.push(a) });
  await w.onMempool('a', tx('big', [], [['tWARM', 49_000]], { shieldedOut: 49_001n * ZEC }), 5_000);
  assert.deepEqual(alerts.map((a) => a.rule), ['deshield']);
  assert.deepEqual(asked, [5_000 - DEFAULTS.incidentBlocks]); // history is asked about before the one-day cutoff
});

test('a server that corrects its block at a height (short reorg) is re-read, so the height confirms instead of hanging', async () => {
  const { w, alerts } = setup();
  await w.onMempool('a', tx('r1', [['fund', 0]], [['tTHIEF', 2_000], ['tEX', 97_999]], { expiry: 103 }), 101);
  await w.onBlock('a', 101, 'H101', ['cb', 'r1']);
  await w.onBlock('b', 101, 'STALE', ['cb']);        // b briefly on another block
  await w.onBlock('b', 101, 'H101', ['cb', 'r1']);   // b re-read after the reorg
  for (const h of [102, 103]) { await w.onBlock('a', h, `H${h}`, ['cb']); await w.onBlock('b', h, `H${h}`, ['cb']); }
  assert.deepEqual(alerts.map((a) => [a.rule, a.status]), [['first_move', 'mempool'], ['status', 'confirmed']]); // never "dropped"
  assert.equal(w.health().confirmedHeight, 103);
});

test('a third server that reports a different block after two agree is counted once and named', async () => {
  const { w } = setup();
  await w.onBlock('a', 101, 'H101', ['cb101']);
  await w.onBlock('b', 101, 'H101', ['cb101']);
  assert.equal(w.health().confirmedHeight, 101);
  await w.onBlock('c', 101, 'H101x', ['cb101']);
  await w.onBlock('c', 101, 'H101x', ['cb101']); // the same report re-read is not a second disagreement
  const h = w.health();
  assert.equal(h.disagreements, 1);
  assert.equal(h.hosts.c.offHash, 1);
  assert.equal(h.hosts.a.offHash, 0);
});

test('three servers with three different blocks at one height count as one disagreement and nothing confirms', async () => {
  const { w } = setup();
  await w.onBlock('a', 101, 'H1', ['cb101']);
  await w.onBlock('b', 101, 'H2', ['cb101']);
  await w.onBlock('c', 101, 'H3', ['cb101']);
  assert.equal(w.health().disagreements, 1);
  assert.equal(w.health().confirmedHeight, 0);
});

test('a server that disagreed before the others confirmed is named when they do', async () => {
  const { w } = setup();
  await w.onBlock('a', 101, 'H101', ['cb101']);
  await w.onBlock('c', 101, 'H101x', ['cb101']);
  await w.onBlock('b', 101, 'H101', ['cb101']);
  assert.equal(w.health().hosts.c.offHash, 1);
  assert.equal(w.health().hosts.b.offHash, 0);
});

test('a transaction mined in a block that confirms late is not reported dropped when a later block confirms first', async () => {
  const { w, alerts } = setup();
  const h = tx('late1', [['fund', 0]], [['tTHIEF', 2_000], ['tEX', 97_999]], { expiry: 103 });
  await w.onMempool('a', h, 102);
  for (const s of ['a', 'b']) await w.onBlock(s, 101, 'H101', ['cb101']);
  await w.onBlock('a', 102, 'H102', ['cb102', 'late1']); // only one server has 102 so far
  for (const s of ['a', 'b']) await w.onBlock(s, 103, 'H103', ['cb103']);
  await w.onBlock('b', 102, 'H102', ['cb102', 'late1']);
  assert.deepEqual(alerts.map((a) => [a.rule, a.status]), [['first_move', 'mempool'], ['status', 'confirmed']]);
});

test('a block whose transaction lookup fails halfway is not counted as done: the next report retries it and the outflow alerts', async () => {
  const { w, alerts } = setup({ startHeight: 100 });
  const big = tx('f1big', [['fund', 0]], [['tTHIEF', 60_000], ['tEX', 39_999]]);
  let fail = true;
  (w as any).o.chain.getTransaction = async (txid: string) => { if (txid === 'f1other' && fail) { fail = false; throw new Error('all servers timed out'); } return txid; };
  tx('f1other', [['elsewhere', 0]], [['tX', 1]]);
  await w.onBlock('a', 101, 'H101', ['cb', 'f1other', big]);
  await assert.rejects(w.onBlock('b', 101, 'H101', ['cb', 'f1other', big]));
  for (const s of ['a', 'b']) await w.onBlock(s, 102, 'H102', ['cb']);
  assert.equal(w.health().safeHeight, 100, 'the failed block holds the safe height');
  await w.onBlock('a', 101, 'H101', ['cb', 'f1other', big]); // the re-read
  assert.deepEqual(alerts.map((a) => [a.rule, a.status, a.txids.join()]), [['first_move', 'confirmed', 'f1big']]);
  assert.equal(w.health().safeHeight, 102);
});

test('a height stuck for more than 200 blocks does not lose the confirmed blocks above it', async () => {
  const { w } = setup();
  for (const s of ['a', 'b']) await w.onBlock(s, 100, 'H100', ['cb']);
  await w.onBlock('a', 101, 'H101', ['cb']);
  await w.onBlock('b', 101, 'H101x', ['cb']);
  for (let h = 102; h <= 311; h++) for (const s of ['a', 'b']) await w.onBlock(s, h, `H${h}`, ['cb']);
  assert.equal(w.health().safeHeight, 100);
  await w.onBlock('b', 101, 'H101', ['cb']); // b corrects its block
  assert.equal(w.health().safeHeight, 311);
});

test('a block both servers confirmed is replaced (reorg): the replacement is read, so its transactions confirm instead of later reading "dropped"', async () => {
  const { w, alerts } = setup();
  await w.onMempool('a', tx('g1', [['fund', 0]], [['tTHIEF', 2_000], ['tEX', 97_999]], { expiry: 104 }), 101);
  await w.onBlock('a', 101, 'H101', ['cb']);           // both agree on a block without g1
  await w.onBlock('b', 101, 'H101', ['cb']);
  await w.onBlock('a', 101, 'H101r', ['cb', 'g1']);    // the chain reorganises: the new block at 101 holds g1
  await w.onBlock('b', 101, 'H101r', ['cb', 'g1']);
  for (const h of [102, 103, 104]) { await w.onBlock('a', h, `H${h}`, ['cb']); await w.onBlock('b', h, `H${h}`, ['cb']); }
  assert.deepEqual(alerts.map((a) => [a.rule, a.status]), [['first_move', 'mempool'], ['status', 'confirmed']]);
  assert.equal(w.health().reorgs, 1);
});

test('one server alone switching a confirmed block is not a reorg until a second server agrees', async () => {
  const { w, alerts } = setup();
  await w.onMempool('a', tx('g2', [['fund', 0]], [['tTHIEF', 2_000], ['tEX', 97_999]], { expiry: 0 }), 101);
  await w.onBlock('a', 101, 'H101', ['cb']);
  await w.onBlock('b', 101, 'H101', ['cb']);
  await w.onBlock('c', 101, 'H101r', ['cb', 'g2']);
  assert.deepEqual(alerts.map((a) => [a.rule, a.status]), [['first_move', 'mempool']]);
  assert.equal(w.health().reorgs, 0);
});

test('memory stays bounded: confirmed transactions older than two days are forgotten once the chain moves past them', async () => {
  const { w } = setup({ startHeight: 100 });
  await w.onMempool('a', tx('p1', [['fund', 0]], [['tTHIEF', 2_000], ['tEX', 97_999]]), 101);
  const block = async (x: number, txs: string[] = ['cb']) => { await w.onBlock('a', x, `H${x}`, txs); await w.onBlock('b', x, `H${x}`, txs); };
  await block(101, ['cb', 'p1']);
  assert.deepEqual([w.sizes().built, w.sizes().seen], [1, 1]);
  const keep = 2 * DEFAULTS.incidentBlocks; // two days of 25 s blocks
  for (let x = 102; x <= 101 + keep; x++) await block(x);
  assert.deepEqual([w.sizes().built, w.sizes().seen], [1, 1], 'kept while within two days');
  await block(102 + keep);
  assert.deepEqual([w.sizes().built, w.sizes().seen], [0, 0], 'forgotten after two days');
});

test('a forgotten transaction seen again much later raises nothing new', async () => {
  const { w, alerts } = setup({ startHeight: 100 });
  const h = tx('p2', [['fund', 0]], [['tTHIEF', 2_000], ['tEX', 97_999]]);
  await w.onMempool('a', h, 101);
  const block = async (x: number, txs: string[] = ['cb']) => { await w.onBlock('a', x, `H${x}`, txs); await w.onBlock('b', x, `H${x}`, txs); };
  await block(101, ['cb', 'p2']);
  for (let x = 102; x <= 102 + 2 * DEFAULTS.incidentBlocks; x++) await block(x);
  const before = alerts.length;
  await w.onMempool('c', h, 200_000); // a server replaying old history: its coin is long spent, so nothing resolves
  assert.equal(alerts.length, before);
});
