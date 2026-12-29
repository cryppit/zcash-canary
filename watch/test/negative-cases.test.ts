// Published negative cases (forum t/60424 post 19): what must NOT raise an alert, or must raise exactly one.
// Live shape throughout: every address is its own unit, with no owner names (watchList()).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, initState, DEFAULTS, ZEC, type Tx, type Alert, type ClusterSeed } from '../src/engine.ts';
import { watchList } from '../src/watchlist.ts';

const unit = (address: string, zec: bigint): ClusterSeed => ({ cluster: address, balance: zec * ZEC, peak30d: zec * ZEC, medianDailyOutflow: 0n, dailyOutflowTxs: 0 });
const state = (...u: Array<[string, bigint]>) =>
  initState(DEFAULTS, watchList({ addresses: u.map(([address]) => ({ address })) }), u.map(([a, z]) => unit(a, z)));
const out = (address: string, zec: bigint, fresh = true): Tx['outputs'][number] => ({ address, pool: 'transparent', value: zec * ZEC, fresh });
const tx = (txid: string, height: number, inputs: Array<[string, bigint]>, outputs: Tx['outputs'], seen: Tx['seen'] = 'block'): Tx =>
  ({ txid, height, seen, inputs: inputs.map(([address, zec]) => ({ address, value: zec * ZEC })), outputs, shieldedOut: 0n });
const rules = (a: Alert[]) => a.map((x) => x.rule);
const held = (s: ReturnType<typeof state>, ...addrs: string[]) =>
  [...new Set(addrs.map((a) => { let k = a; while (s.alias.has(k)) k = s.alias.get(k)!; return k; }))].reduce((t, k) => t + (s.clusters.get(k)?.balance ?? 0n), 0n);

test('reorg duplicate: the same transaction mined again in a replacement block raises nothing new', () => {
  const s = state(['tA', 5_000n]);
  const t = tx('r1', 100, [['tA', 5_000n]], [out('tNEW', 2_000n), out('tA', 3_000n, false)]);
  assert.deepEqual(rules(apply(s, t)), ['first_move']);
  assert.deepEqual(apply(s, { ...t, height: 101 }), []); // the reorg put it in block 101 instead of 100
  assert.deepEqual(apply(s, t), []);
  assert.equal(s.clusters.get('tA')!.balance, 3_000n * ZEC); // counted once
});

test('reorg duplicate: seen in the mempool, mined, then mined again after a reorg: one alert, one confirmation', () => {
  const s = state(['tA', 5_000n]);
  const t = tx('r2', 100, [['tA', 5_000n]], [out('tNEW', 2_000n), out('tA', 3_000n, false)], 'mempool');
  assert.deepEqual(rules(apply(s, t)), ['first_move']);
  assert.deepEqual(rules(apply(s, { ...t, seen: 'block' })), ['status']);
  assert.deepEqual(apply(s, { ...t, seen: 'block', height: 101 }), []);
});

test('change output: a 3,000 ZEC coin paying 200 with 2,800 change back is a 200 ZEC outflow, not 3,000', () => {
  const s = state(['tA', 3_000n]);
  assert.deepEqual(apply(s, tx('c1', 100, [['tA', 3_000n]], [out('tPAY', 200n), out('tA', 2_800n, false)])), []);
  assert.equal(s.clusters.get('tA')!.balance, 2_800n * ZEC);
});

test('several inputs from one wallet: change back to one of them is netted out across all of them', () => {
  const s = state(['tA', 3_000n], ['tB', 3_000n]);
  assert.deepEqual(apply(s, tx('m1', 100, [['tA', 3_000n], ['tB', 3_000n]], [out('tPAY', 300n), out('tB', 5_700n, false)])), []);
  assert.equal(held(s, 'tA', 'tB'), 5_700n * ZEC); // 300 left; the other 2,700 moved inside the wallet
});

test('several inputs from one wallet: pieces each under the floor alert once together, citing every input', () => {
  const s = state(['tA', 600n], ['tB', 600n]);
  const a = apply(s, tx('m2', 100, [['tA', 600n], ['tB', 600n]], [out('tNEW', 1_200n)]));
  assert.deepEqual(rules(a), ['first_move', 'drain']);
  assert.deepEqual(a[0].sources, ['tA', 'tB']);
  assert.equal(a[0].amountZat, 1_200n * ZEC);
  assert.equal(a[0].fractionOfPeak, 1);
});

test('several inputs from one wallet: they stay one unit afterwards, so a later move is measured against the whole wallet', () => {
  const s = state(['tA', 3_000n], ['tB', 3_000n]);
  apply(s, tx('m3', 100, [['tA', 3_000n], ['tB', 3_000n]], [out('tPAY', 300n), out('tB', 5_700n, false)]));
  const a = apply(s, tx('m4', 110, [['tB', 5_700n]], [out('tNEW', 5_700n)]));
  assert.deepEqual(rules(a), ['first_move', 'drain']);
  assert.equal(a[0].fractionOfPeak, 1); // 6,000 of the wallet's 6,000, not 5,700 of tB's own 3,000
  assert.equal(held(s, 'tA', 'tB'), 0n);
});

test('a wallet spending one watched address and paying another watched address is two units: an outflow to a known address', () => {
  const s = state(['tA', 3_000n], ['tB', 3_000n]);
  const a = apply(s, tx('k1', 100, [['tA', 3_000n]], [out('tB', 3_000n, false)]));
  assert.deepEqual(a.map((x) => [x.rule, x.destination]), [['first_move', 'known'], ['drain', undefined]]);
  assert.equal(s.clusters.get('tB')!.balance, 6_000n * ZEC);
});

test('known limit: change sent to a brand-new address cannot be told apart from a payment, so it counts as leaving', () => {
  const s = state(['tA', 3_000n]);
  const a = apply(s, tx('f1', 100, [['tA', 3_000n]], [out('tPAY', 200n), out('tCHANGE2', 2_800n)]));
  assert.deepEqual(rules(a), ['first_move', 'drain']);
  assert.equal(a[0].destination, 'fresh'); // worded as a move to a new address, nothing more
});
