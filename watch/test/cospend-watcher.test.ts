// The watcher's side of joining unwatched co-spenders (forum t/60424 post 23): resolve the other inputs from their
// previous transactions, alert, then pull the new address's unspent coins with one GetAddressUtxos call; coins the
// server already shows as spent (it is ahead of us) are caught by reading the following blocks' inputs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Watcher, type Chain, type PulledUtxo } from '../src/watcher.ts';
import { initState, DEFAULTS, ZEC, type Alert } from '../src/engine.ts';
import type { Parsed } from '../src/txparse.ts';

const TX: Record<string, Parsed> = {};
const tx = (txid: string, inputs: Array<[string, number]>, outputs: Array<[string | null, number]>, o: { pq?: boolean } = {}): string => {
  TX[txid] = { txid, version: 5, expiryHeight: 0,
    inputs: inputs.map(([prevTxid, prevIndex]) => ({ prevTxid, prevIndex, pq: !!o.pq })),
    outputs: outputs.map(([address, zec], index) => ({ index, pq: !!o.pq, value: BigInt(zec) * ZEC, script: null, address })),
    shieldedOut: 0n, shieldedIn: 0n };
  return txid;
};
const parse = (hex: string) => { const p = TX[hex]; if (!p) throw new Error(`unknown ${hex}`); return p; };
const utxo = (txid: string, index: number, address: string, zec: number, height: number): PulledUtxo => ({ txid, index, address, value: BigInt(zec) * ZEC, height });

interface Opts { pull?: (a: string[]) => Promise<PulledUtxo[]>; failTx?: Set<string>; startHeight?: number; noPull?: boolean; tip?: number }
function setup(o: Opts = {}) {
  // tW: a quiet holder of 3,000 ZEC in one coin.
  const engine = initState(DEFAULTS, [{ address: 'tW', cluster: 'w' }],
    [{ cluster: 'w', balance: 3_000n * ZEC, peak30d: 3_000n * ZEC, medianDailyOutflow: 0n, dailyOutflowTxs: 0 }]);
  const log: string[] = [];
  const calls = { getTransaction: [] as string[], pulls: [] as string[][] };
  const chain: Chain = {
    getTransaction: async (txid) => { calls.getTransaction.push(txid); if (o.failTx?.has(txid)) throw new Error('down'); return txid; },
    hasHistoryBefore: async () => false,
    ...(o.noPull ? {} : { getAddressUtxos: async (a: string[], minHeight: number) => { calls.pulls.push(a); log.push('pull'); return { tip: o.tip ?? minHeight, utxos: o.pull ? await o.pull(a) : [] }; } }),
  };
  const alerts: Alert[] = [];
  const w = new Watcher({ engine, chain, parse, agree: 2, startHeight: o.startHeight ?? 100,
    utxos: [{ txid: 'fund', index: 0, address: 'tW', value: 3_000n * ZEC }], emit: (a) => { alerts.push(a); log.push(a.rule); } });
  const balance = () => { let k = 'w'; while (engine.alias.has(k)) k = engine.alias.get(k)!; return engine.clusters.get(k)!.balance; };
  const block = async (h: number, txids: string[], hosts = ['a', 'b']) => { for (const host of hosts) await w.onBlock(host, h, `H${h}`, [`cb${h}`, ...txids]); };
  const indexed = (k: string) => (w as unknown as { index: Map<string, unknown> }).index.has(k);
  return { w, engine, alerts, calls, log, balance, block, indexed };
}

// tX holds 5,000 in px:0 and 20,000 in py:1 (mined at 90); tW and tX spend together to a new address.
tx('px', [['old', 0]], [['tX', 5_000]]);
tx('py', [['old', 1]], [['tOTHER', 1], ['tX', 20_000]]);

test('a co-spend: the other input is read from its previous transaction and counts in the alert; its coins are pulled after the alert', async () => {
  const { w, alerts, calls, log, balance } = setup({ pull: async () => [utxo('px', 0, 'tX', 5_000, 90), utxo('py', 1, 'tX', 20_000, 90)] });
  await w.onMempool('a', tx('j1', [['fund', 0], ['px', 0]], [['tNEW', 8_000]]), 101);
  assert.deepEqual(alerts.map((a) => [a.rule, a.amountZat]), [['first_move', 8_000n * ZEC], ['drain', 8_000n * ZEC]]);
  assert.deepEqual(calls.getTransaction, ['px']);
  assert.deepEqual(calls.pulls, [['tX']]); // one call for the new address
  assert.deepEqual(log, ['first_move', 'drain', 'pull']); // the alert goes out first
  // px:0 is still unspent on the server (j1 is only in the mempool): not counted twice. py:1 is new to the wallet.
  assert.equal(balance(), 20_000n * ZEC);
  assert.deepEqual(w.health().counts.joined, 1);
});

test('a joined address sending alone later is seen: its pulled coin resolves from the index', async () => {
  const { w, alerts, calls } = setup({ pull: async () => [utxo('py', 1, 'tX', 20_000, 90)] });
  await w.onMempool('a', tx('j2', [['fund', 0], ['px', 0]], [['tNEW', 8_000]]), 101);
  const before = calls.getTransaction.length;
  await w.onMempool('a', tx('s2', [['py', 1]], [['tNEW2', 20_000]]), 101);
  assert.equal(calls.getTransaction.length, before); // no lookup: the coin is in the index
  assert.deepEqual(alerts.map((a) => [a.rule, a.cluster]).at(-1), ['escalation', 'w']);
});

test('a pulled coin from a block not read yet counts once: reading its block later does not add it again', async () => {
  const { w, balance, block } = setup({ pull: async () => [utxo('py', 1, 'tX', 20_000, 90), utxo('pn', 0, 'tX', 7, 101)] });
  tx('pn', [['outside', 3]], [['tX', 7]]);
  await w.onMempool('a', tx('j3', [['fund', 0], ['px', 0]], [['tNEW', 8_000]]), 101);
  assert.equal(balance(), 20_007n * ZEC);
  await block(101, ['j3', 'pn']);
  assert.equal(balance(), 20_007n * ZEC);
});

test('in a block: a pulled coin from later in the same block counts once when that transaction is read', async () => {
  const { balance, block } = setup({ pull: async () => [utxo('d1', 0, 'tX', 7, 101)] });
  tx('d1', [['outside', 0]], [['tX', 7]]);
  TX.outside = TX.outside ?? { txid: 'outside', version: 5, expiryHeight: 0, inputs: [], outputs: [{ index: 0, pq: false, value: 7n * ZEC, script: null, address: 'tOUT' }], shieldedOut: 0n, shieldedIn: 0n };
  await block(101, [tx('j4', [['fund', 0], ['px', 0]], [['tNEW', 8_000]]), 'd1']);
  assert.equal(balance(), 7n * ZEC); // d1's 7 ZEC, once (from reading d1, not from the pull as well)
});

test('a coin the server already shows as spent (later in the same block) is caught by reading that spend\'s inputs', async () => {
  const { alerts, balance, block } = setup({ pull: async () => [] }); // py:1 is gone from the server's view
  await block(101, [tx('j5', [['fund', 0], ['px', 0]], [['tNEW', 8_000]]), tx('s5', [['py', 1]], [['tNEW3', 20_000]])]);
  assert.deepEqual(alerts.filter((a) => a.rule !== 'status').map((a) => [a.rule, a.cluster]).at(-1), ['escalation', 'w']);
  assert.equal(balance(), 0n);
});

test('those extra reads stop after the highest height any server has reported', async () => {
  const { calls, block } = setup({ pull: async () => [] });
  await block(101, [tx('j6', [['fund', 0], ['px', 0]], [['tNEW', 8_000]])]);
  await block(102, [tx('u6', [['elsewhere', 0]], [['tQ', 1]])]); // up to the reported tip + 1: still read
  const at = calls.getTransaction.length;
  await block(103, [tx('u7', [['elsewhere', 1]], [['tQ', 1]])]);
  assert.equal(calls.getTransaction.filter((t) => t === 'elsewhere').length, 1); // read for u6 only
  assert.equal(calls.getTransaction.length, at + 1); // block 103: only u7 itself is fetched, not its inputs
});

test('a failed pull is retried two blocks later, and the extra reads stay on until it works', async () => {
  let n = 0;
  const { w, balance, block } = setup({ pull: async () => { if (n++ === 0) throw new Error('down'); return [utxo('py', 1, 'tX', 20_000, 90)]; } });
  await w.onMempool('a', tx('j7', [['fund', 0], ['px', 0]], [['tNEW', 8_000]]), 101);
  assert.equal(w.health().counts.pullErrors, 1);
  assert.equal(balance(), 0n);
  await block(101, ['j7']);
  assert.equal(balance(), 0n); // waits: the first retry is at the safe height + 2
  await block(102, []);
  assert.equal(balance(), 20_000n * ZEC);
  assert.equal(w.health().counts.pullErrors, 1);
});

test('a failed lookup of the other input leaves it out: the alert still goes out on the watched part', async () => {
  const { w, alerts, engine } = setup({ failTx: new Set(['px']) });
  await w.onMempool('a', tx('j8', [['fund', 0], ['px', 0]], [['tNEW', 8_000]]), 101);
  assert.deepEqual(alerts.map((a) => [a.rule, a.amountZat])[0], ['first_move', 3_000n * ZEC]);
  assert.equal(engine.joined.has('tX'), false);
  assert.equal(w.health().counts.prevoutErrors, 1);
});

test('a PQ co-spender joins and counts, but has no address string to pull by', async () => {
  tx('pqprev', [['old', 2]], [['pq:c0ffee', 4_000]], { pq: true });
  const { w, alerts, calls, engine } = setup();
  TX.jpq = { txid: 'jpq', version: 7, expiryHeight: 0, inputs: [{ prevTxid: 'fund', prevIndex: 0, pq: false }, { prevTxid: 'pqprev', prevIndex: 0, pq: true }],
    outputs: [{ index: 0, pq: false, value: 7_000n * ZEC, script: null, address: 'tNEW' }], shieldedOut: 0n, shieldedIn: 0n };
  await w.onMempool('a', 'jpq', 101);
  assert.equal(alerts[0].amountZat, 7_000n * ZEC);
  assert.equal(engine.joined.get('pq:c0ffee'), 'w');
  assert.deepEqual(calls.pulls, []);
});

test('at most 64 previous transactions are read for one transaction; the rest are counted, not hidden', async () => {
  const { w, calls } = setup();
  const ins: Array<[string, number]> = [['fund', 0]];
  for (let i = 0; i < 70; i++) { tx(`many${i}`, [['old', 100 + i]], [[`tM${i}`, 1]]); ins.push([`many${i}`, 0]); }
  await w.onMempool('a', tx('j9', ins, [['tNEW', 3_070]]), 101);
  assert.equal(calls.getTransaction.length, 64);
  assert.equal(w.health().counts.prevoutSkipped, 6);
});

test('without a UTXO lookup (the backtest), joins still count and nothing is pulled or read extra', async () => {
  const { w, alerts, calls, block } = setup({ noPull: true });
  await w.onMempool('a', tx('j10', [['fund', 0], ['px', 0]], [['tNEW', 8_000]]), 101);
  assert.equal(alerts[0].amountZat, 8_000n * ZEC);
  await block(101, ['j10', tx('u10', [['elsewhere', 2]], [['tQ', 1]])]);
  assert.equal(calls.getTransaction.includes('elsewhere'), false);
});

// Found by the independent review (30 Dec): each of these counted coins twice or counted coins that don't exist.
test('review 1: a co-spent input whose lookup failed is not pulled back in as unspent (the mempool copy still lists it)', async () => {
  const { w, balance, block, indexed } = setup({ failTx: new Set(['py']), pull: async () => [utxo('px', 0, 'tX', 5_000, 90), utxo('py', 1, 'tX', 20_000, 90)] });
  await w.onMempool('a', tx('r1', [['fund', 0], ['px', 0], ['py', 1]], [['tNEW', 28_000]]), 101);
  await block(101, ['r1']);
  assert.equal(balance(), 0n);
  assert.equal(indexed('py:1'), false);
});

test('review 2: a coin a transaction we read has spent is not taken from a pull (a server behind us still lists it)', async () => {
  const { balance, block } = setup({ pull: async () => [utxo('px', 0, 'tX', 5_000, 90), utxo('py', 1, 'tX', 20_000, 90)] });
  await block(101, [tx('r2', [['fund', 0], ['px', 0]], [['tNEW', 8_000]])]);
  assert.equal(balance(), 20_000n * ZEC);
});

test('review 2: a pull answered by a server whose tip is below the height we have read is refused and retried', async () => {
  const { w, balance, block } = setup({ tip: 99, pull: async () => [utxo('py', 1, 'tX', 20_000, 90)] });
  await block(101, [tx('r2b', [['fund', 0], ['px', 0]], [['tNEW', 8_000]])]);
  assert.equal(balance(), 0n);
  assert.equal(w.health().counts.pullErrors, 1);
});

test('review 3: a coin read from a transaction we had not read yet counts once, and its spent coin is not indexed', async () => {
  const { w, balance, block, indexed } = setup({ pull: async () => [] });
  await w.onMempool('a', tx('r3', [['fund', 0], ['px', 0]], [['tNEW', 8_000]]), 101);
  tx('m0', [['outside', 0]], [['tX', 7]]);
  await w.onMempool('a', tx('m', [['m0', 0]], [['tQ', 7]]), 101);
  await block(101, ['r3', 'm0', 'm']);
  assert.equal(balance(), 0n);
  assert.equal(indexed('m0:0'), false);
});

test('review 4: blocks confirmed out of order: a pulled coin from the unread block counts once when that block is read', async () => {
  const { balance, block } = setup({ pull: async () => [utxo('d4', 0, 'tX', 7, 101)] });
  tx('d4', [['outside', 4]], [['tX', 7]]);
  await block(101, ['d4'], ['a']);
  await block(102, [tx('r4', [['fund', 0], ['px', 0]], [['tNEW', 8_000]])]);
  await block(101, ['d4'], ['b']);
  assert.equal(balance(), 7n * ZEC);
});

test('review 5: a pull that keeps failing backs off and is given up after 8 tries, which ends the extra reads', async () => {
  const { w, block, calls } = setup({ pull: async () => { throw new Error('down'); } });
  await block(101, [tx('r5', [['fund', 0], ['px', 0]], [['tNEW', 8_000]])]);
  for (let h = 102; h <= 400; h++) await block(h, []);
  assert.equal(calls.pulls.length, 9); // the first try and 8 retries, spread out
  assert.equal(w.health().counts.pullsAbandoned, 1);
  const n = calls.getTransaction.length;
  await block(401, [tx('u5', [['elsewhere', 9]], [['tQ', 1]])]);
  assert.equal(calls.getTransaction.length, n + 1); // u5 only: no extra reads
});

test('a change output to an address joining in the same transaction is not looked up as new', async () => {
  const { w, calls } = setup();
  const before = { ...calls };
  let asked = 0;
  (w as unknown as { o: { chain: Chain } }).o.chain.hasHistoryBefore = async () => { asked++; return false; };
  await w.onMempool('a', tx('r6', [['fund', 0], ['px', 0]], [['tNEW', 7_000], ['tX', 1_000]]), 101);
  assert.equal(asked, 1); // tNEW only
  void before;
});

test('checkpoint and restore keep the joins, a pending pull and the extra-read height', async () => {
  let fail = true;
  const pull = async () => { if (fail) throw new Error('down'); return [utxo('py', 1, 'tX', 20_000, 90)]; };
  const a = setup({ pull });
  await a.w.onMempool('a', tx('j11', [['fund', 0], ['px', 0]], [['tNEW', 8_000]]), 101);
  const text = await a.w.checkpoint();
  const b = setup({ pull });
  const w2 = Watcher.restore(text, { engine: b.engine, chain: { getTransaction: async (t) => t, hasHistoryBefore: async () => false, getAddressUtxos: async (_a, minHeight) => ({ tip: minHeight, utxos: await pull() }) }, parse, agree: 2, utxos: [], emit: () => {} });
  assert.equal(b.engine.joined.get('tX'), 'w');
  fail = false;
  for (const host of ['a', 'b']) await w2.onBlock(host, 101, 'H101', ['cb101', 'j11']);
  for (const host of ['a', 'b']) await w2.onBlock(host, 102, 'H102', ['cb102']);
  let k = 'w'; while (b.engine.alias.has(k)) k = b.engine.alias.get(k)!;
  assert.equal(b.engine.clusters.get(k)!.balance, 20_000n * ZEC);
});
