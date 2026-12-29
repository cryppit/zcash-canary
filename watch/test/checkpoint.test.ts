import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode, decode } from '../src/checkpoint.ts';
import { Watcher, CheckpointMismatch, type Chain } from '../src/watcher.ts';
import { initState, DEFAULTS, ZEC, type Alert, type Watch, type ClusterSeed } from '../src/engine.ts';
import type { Parsed } from '../src/txparse.ts';

const TX: Record<string, Parsed> = {};
const tx = (txid: string, inputs: Array<[string, number]>, outputs: Array<[string | null, number]>, expiry = 0): string => {
  TX[txid] = { txid, version: 5, expiryHeight: expiry,
    inputs: inputs.map(([prevTxid, prevIndex]) => ({ prevTxid, prevIndex, pq: false })),
    outputs: outputs.map(([address, zec], index) => ({ index, pq: false, value: BigInt(zec) * ZEC, script: null, address })),
    shieldedOut: 0n, shieldedIn: 0n };
  return txid;
};
const parse = (hex: string) => { const p = TX[hex]; if (!p) throw new Error(`unknown ${hex}`); return p; };
const chain: Chain = { getTransaction: async (txid) => txid, hasHistoryBefore: async () => false };
const WATCH: Watch[] = [{ address: 'tEX', cluster: 'ex' }];
const SEED: ClusterSeed[] = [{ cluster: 'ex', balance: 100_000n * ZEC, peak30d: 100_000n * ZEC, medianDailyOutflow: 500n * ZEC, dailyOutflowTxs: 2 }];
const opts = (alerts: Alert[], watch = WATCH, config = DEFAULTS) => ({ engine: initState(config, watch, SEED), chain, parse, agree: 2,
  utxos: [{ txid: 'fund', index: 0, address: 'tEX', value: 100_000n * ZEC }], emit: (a: Alert) => alerts.push(a) });

test('encode/decode keeps Maps, Sets, bigints and nesting exactly', () => {
  const v = { m: new Map<string, unknown>([['a', { s: new Set(['x', 'y']), n: 12345678901234567890n }]]), arr: [1n, 'two', null], plain: { k: 'v' } };
  assert.deepEqual(decode(encode(v)), v);
  assert.equal(encode(decode(encode(v))), encode(v));
});

// Two outflows from tEX: the first in block 101, the second in block 102; and a pending one that later expires.
const m1 = tx('cp-m1', [['fund', 0]], [['tA', 2_000], ['tEX', 60_000], ['tEX', 37_999]]);
const m2 = tx('cp-m2', [['cp-m1', 1]], [['tB', 20_000], ['tEX', 39_999]]);
const m3 = tx('cp-m3', [['cp-m1', 2]], [['tC', 9_000], ['tEX', 28_998]], 104); // crosses 10,000 ZEC in the mempool, never mined
async function part1(w: Watcher) {
  await w.onMempool('a', m1, 101);
  for (const h of ['a', 'b']) await w.onBlock(h, 101, 'H101', ['cb', m1]);
}
async function part2(w: Watcher) {
  await w.onMempool('a', m3, 102);
  for (const h of ['a', 'b']) await w.onBlock(h, 102, 'H102', ['cb', m2]);
  for (const h of ['a', 'b']) await w.onBlock(h, 103, 'H103', ['cb']);
  for (const h of ['a', 'b']) await w.onBlock(h, 104, 'H104', ['cb']); // m3 expires unmined
}

test('stopping after a checkpoint and restoring gives exactly the alerts of an uninterrupted run', async () => {
  const straight: Alert[] = [];
  const w1 = new Watcher(opts(straight));
  await part1(w1); await part2(w1);
  assert.deepEqual(straight.map((a) => [a.rule, a.status, a.txids.join()]), [['first_move', 'mempool', 'cp-m1'], ['status', 'confirmed', 'cp-m1'],
    ['escalation', 'mempool', 'cp-m3'], ['escalation', 'confirmed', 'cp-m2'], ['status', 'dropped', 'cp-m3']]);

  const resumed: Alert[] = [];
  const w2 = new Watcher(opts(resumed));
  await part1(w2);
  await w2.onMempool('a', m3, 102); // pending when the process stops
  const saved = await w2.checkpoint();
  const w3 = Watcher.restore(saved, opts(resumed));
  for (const h of ['a', 'b']) await w3.onBlock(h, 102, 'H102', ['cb', m2]);
  for (const h of ['a', 'b']) await w3.onBlock(h, 103, 'H103', ['cb']);
  for (const h of ['a', 'b']) await w3.onBlock(h, 104, 'H104', ['cb']);
  await w3.onMempool('b', m3, 104); // a server re-sends it after the restart: no second alert
  assert.deepEqual(resumed.map((a) => a.id), straight.map((a) => a.id));
  assert.equal(w3.health().safeHeight, 104);
});

test('the safe height is the highest height with every block below it confirmed', async () => {
  const w = new Watcher(opts([]));
  for (const h of ['a', 'b']) await w.onBlock(h, 101, 'H101', ['cb']);
  for (const h of ['a', 'b']) await w.onBlock(h, 103, 'H103', ['cb']); // 102 still waiting for a second server
  await w.onBlock('a', 102, 'H102', ['cb']);
  assert.equal(w.health().confirmedHeight, 103);
  assert.equal(w.health().safeHeight, 101);
  await w.onBlock('b', 102, 'H102', ['cb']);
  assert.equal(w.health().safeHeight, 103);
});

test('a checkpoint made under a different watch list or rule settings is refused', async () => {
  const w = new Watcher(opts([]));
  for (const h of ['a', 'b']) await w.onBlock(h, 101, 'H101', ['cb']);
  const saved = await w.checkpoint();
  assert.throws(() => Watcher.restore(saved, opts([], [...WATCH, { address: 'tNEW', cluster: 'ex' }])), CheckpointMismatch);
  assert.throws(() => Watcher.restore(saved, opts([], WATCH, { ...DEFAULTS, floor: DEFAULTS.floor + 1n })), CheckpointMismatch);
  assert.equal(Watcher.restore(saved, opts([])).health().safeHeight, 101);
});

test('two addresses joined by a shared spend stay one unit after a restart', async () => {
  const watch: Watch[] = [{ address: 'tJ1', cluster: 'tJ1' }, { address: 'tJ2', cluster: 'tJ2' }];
  const seed = (cluster: string): ClusterSeed => ({ cluster, balance: 3_000n * ZEC, peak30d: 3_000n * ZEC, medianDailyOutflow: 0n, dailyOutflowTxs: 0 });
  const o = (alerts: Alert[]) => ({ engine: initState(DEFAULTS, watch, [seed('tJ1'), seed('tJ2')]), chain, parse, agree: 2,
    utxos: [{ txid: 'fj1', index: 0, address: 'tJ1', value: 3_000n * ZEC }, { txid: 'fj2', index: 0, address: 'tJ2', value: 3_000n * ZEC }],
    emit: (a: Alert) => alerts.push(a) });
  const join = tx('cp-j1', [['fj1', 0], ['fj2', 0]], [['tPAY', 300], ['tJ2', 5_700]]);
  const empty = tx('cp-j2', [['cp-j1', 1]], [['tNEWJ', 5_700]]);
  const alerts: Alert[] = [];
  const w = new Watcher(o(alerts));
  for (const h of ['a', 'b']) await w.onBlock(h, 101, 'H101', ['cb', join]);
  const restored = o(alerts);
  const w2 = Watcher.restore(await w.checkpoint(), restored);
  for (const h of ['a', 'b']) await w2.onBlock(h, 102, 'H102', ['cb', empty]);
  assert.deepEqual(alerts.map((a) => [a.rule, a.sources.join()]), [['first_move', 'tJ1,tJ2'], ['drain', 'tJ2']]);
  assert.equal(alerts[0].fractionOfPeak, 1); // measured against the joined wallet's 6,000, so the join survived the restart
});
