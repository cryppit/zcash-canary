// An address we don't watch spending together with a watched one joins that wallet for good (forum t/60424 posts 21
// and 23): its spent coins count in the move, and its later sends count against the wallet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, credit, dropped, initState, isWatched, DEFAULTS, ZEC, type Tx, type Alert, type ClusterSeed } from '../src/engine.ts';
import { watchList } from '../src/watchlist.ts';

const unit = (address: string, zec: bigint): ClusterSeed => ({ cluster: address, balance: zec * ZEC, peak30d: zec * ZEC, medianDailyOutflow: 0n, dailyOutflowTxs: 0 });
const state = (...u: Array<[string, bigint]>) =>
  initState(DEFAULTS, watchList({ addresses: u.map(([address]) => ({ address })) }), u.map(([a, z]) => unit(a, z)));
const out = (address: string | null, zec: bigint, fresh = true): Tx['outputs'][number] => ({ address, pool: 'transparent', value: zec * ZEC, fresh });
type In = [string, bigint] | [string, bigint, 'credit'];
const tx = (txid: string, height: number, inputs: In[], outputs: Tx['outputs'], seen: Tx['seen'] = 'block'): Tx =>
  ({ txid, height, seen, inputs: inputs.map(([address, zec, c]) => ({ address, value: zec * ZEC, ...(c ? { credit: true } : {}) })), outputs, shieldedOut: 0n });
const rules = (a: Alert[]) => a.map((x) => x.rule);
const rootOf = (s: ReturnType<typeof state>, a: string) => { let k = s.watch.get(a)?.cluster ?? s.joined.get(a)!; while (s.alias.has(k)) k = s.alias.get(k)!; return k; };
const bal = (s: ReturnType<typeof state>, a: string) => s.clusters.get(rootOf(s, a))!.balance;

test('an unwatched address spending with a watched one joins it: its coins count in the move and in what the wallet held', () => {
  const s = state(['tW', 3_000n]);
  const a = apply(s, tx('c1', 100, [['tW', 3_000n], ['tX', 5_000n, 'credit']], [out('tNEW', 8_000n)]));
  assert.deepEqual(rules(a), ['first_move', 'drain']);
  assert.equal(a[0].amountZat, 8_000n * ZEC); // not 3,000: the unwatched address's 5,000 left in the same send
  assert.deepEqual(a[0].sources, ['tW', 'tX']);
  assert.equal(a[0].fractionOfPeak, 1); // 8,000 of the 8,000 the wallet held, not 8,000 of tW's 3,000
  assert.ok(isWatched(s, 'tX'));
  assert.equal(rootOf(s, 'tX'), 'tW');
  assert.equal(bal(s, 'tW'), 0n);
});

test('a joined address sending alone later counts against the whole wallet', () => {
  const s = state(['tW', 50_000n]);
  apply(s, tx('c1', 100, [['tW', 10n], ['tX', 10n, 'credit']], [out('tW', 20n, false)])); // consolidation: nothing leaves
  credit(s, 'tX', 20_000n * ZEC); // its other coins, pulled after the join
  assert.equal(bal(s, 'tW'), 70_010n * ZEC); // 50,000 + tX's 10 spent in c1 + its 20,000 pulled
  const a = apply(s, tx('c2', 200, [['tX', 20_000n]], [out('tNEW', 20_000n)]));
  assert.deepEqual(rules(a), ['first_move']);
  assert.equal(a[0].cluster, 'tW');
  assert.deepEqual(a[0].sources, ['tX']);
});

test('change back to a joined address nets out', () => {
  const s = state(['tW', 3_000n]);
  const a = apply(s, tx('c1', 100, [['tW', 3_000n], ['tX', 5_000n, 'credit']], [out('tPAY', 100n), out('tX', 7_900n, false)]));
  assert.deepEqual(rules(a), []); // 100 ZEC left, under the floor
  assert.equal(bal(s, 'tW'), 7_900n * ZEC);
});

test('joins are transitive: a joined address spending with another unwatched address brings it in too', () => {
  const s = state(['tW', 1_000n]);
  apply(s, tx('c1', 100, [['tW', 1n], ['tX', 1n, 'credit']], [out('tW', 2n, false)]));
  apply(s, tx('c2', 110, [['tX', 1n, 'credit'], ['tY', 4_000n, 'credit']], [out('tNEW', 4_001n)]));
  assert.equal(rootOf(s, 'tY'), 'tW');
});

test('a transaction with no watched input joins nobody (a deposit from two outside addresses)', () => {
  const s = state(['tW', 1_000n]);
  apply(s, tx('d1', 100, [['tA', 5n], ['tB', 5n]], [out('tW', 10n, false)]));
  assert.equal(isWatched(s, 'tA'), false);
  assert.equal(isWatched(s, 'tB'), false);
  assert.equal(bal(s, 'tW'), 1_010n * ZEC);
});

test('joined addresses are kept apart from the watch list, which stays as loaded', () => {
  const s = state(['tW', 1_000n]);
  apply(s, tx('c1', 100, [['tW', 1n], ['tX', 1n, 'credit']], [out('tW', 2n, false)]));
  assert.deepEqual([...s.watch.keys()], ['tW']);
  assert.deepEqual([...s.joined], [['tX', 'tW']]);
});

test('a dropped joining transaction keeps the join and leaves both coins with the wallet', () => {
  const s = state(['tW', 3_000n]);
  apply(s, tx('c1', 100, [['tW', 3_000n], ['tX', 5_000n, 'credit']], [out('tNEW', 8_000n)], 'mempool'));
  dropped(s, 'c1');
  assert.equal(rootOf(s, 'tX'), 'tW');
  assert.equal(bal(s, 'tW'), 8_000n * ZEC); // tW's 3,000 and tX's 5,000 were never spent
});

test('PQ inputs join the same way as t-addresses', () => {
  const s = state(['tW', 3_000n]);
  const a = apply(s, tx('c1', 100, [['tW', 3_000n], ['pq:ab12', 2_000n, 'credit']], [out('tNEW', 5_000n)]));
  assert.equal(a[0].amountZat, 5_000n * ZEC);
  assert.equal(rootOf(s, 'pq:ab12'), 'tW');
});

test('a big deshield landing on a joined address is not a landing on a new outside address', () => {
  const s = state(['tW', 3_000n]);
  apply(s, tx('c1', 100, [['tW', 1n], ['tX', 1n, 'credit']], [out('tW', 2n, false)]));
  const a = apply(s, { txid: 'z1', height: 120, seen: 'block', inputs: [], outputs: [out('tX', 5_000n)], shieldedOut: 5_000n * ZEC });
  assert.deepEqual(rules(a), []);
});

test('credit on an address nobody watches or joined does nothing', () => {
  const s = state(['tW', 3_000n]);
  credit(s, 'tZ', 9n * ZEC);
  assert.equal(bal(s, 'tW'), 3_000n * ZEC);
});

test('an output the watcher already counted (pulled or read earlier) is not credited again when its transaction is read', () => {
  const s = state(['tW', 3_000n]);
  apply(s, tx('c1', 100, [['tW', 1n], ['tX', 1n, 'credit']], [out('tW', 2n, false)]));
  credit(s, 'tX', 7n * ZEC);
  apply(s, tx('d1', 110, [['tOUT', 8n]], [{ address: 'tX', pool: 'transparent', value: 7n * ZEC, fresh: false, counted: true }, out('tW', 1n, false)]));
  assert.equal(bal(s, 'tW'), 3_009n * ZEC); // 3,000 + tX's 1 + the pulled 7 + 1 new: the counted 7 once
});
