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

interface Opts { pull?: (a: string[]) => Promise<PulledUtxo[]>; failTx?: Set<string>; startHeight?: number; noPull?: boolean }
function setup(o: Opts = {}) {
  // tW: a quiet holder of 3,000 ZEC in one coin.
  const engine = initState(DEFAULTS, [{ address: 'tW', cluster: 'w' }],
    [{ cluster: 'w', balance: 3_000n * ZEC, peak30d: 3_000n * ZEC, medianDailyOutflow: 0n, dailyOutflowTxs: 0 }]);
  const log: string[] = [];
  const calls = { getTransaction: [] as string[], pulls: [] as string[][] };
  const chain: Chain = {
    getTransaction: async (txid) => { calls.getTransaction.push(txid); if (o.failTx?.has(txid)) throw new Error('down'); return txid; },
    hasHistoryBefore: async () => false,
    ...(o.noPull ? {} : { getAddressUtxos: async (a: string[]) => { calls.pulls.push(a); log.push('pull'); return o.pull ? o.pull(a) : []; } }),
  };
  const alerts: Alert[] = [];
  const w = new Watcher({ engine, chain, parse, agree: 2, startHeight: o.startHeight ?? 100,
    utxos: [{ txid: 'fund', index: 0, address: 'tW', value: 3_000n * ZEC }], emit: (a) => { alerts.push(a); log.push(a.rule); } });
  const balance = () => { let k = 'w'; while (engine.alias.has(k)) k = engine.alias.get(k)!; return engine.clusters.get(k)!.balance; };
  const block = async (h: number, txids: string[]) => { for (const host of ['a', 'b']) await w.onBlock(host, h, `H${h}`, [`cb${h}`, ...txids]); };
  return { w, engine, alerts, calls, log, balance, block };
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

test('the pull takes only coins mined at heights already read: newer ones arrive with their block', async () => {
  const { w, balance } = setup({ pull: async () => [utxo('py', 1, 'tX', 20_000, 90), utxo('pn', 0, 'tX', 7, 150)] });
  await w.onMempool('a', tx('j3', [['fund', 0], ['px', 0]], [['tNEW', 8_000]]), 101);
  assert.equal(balance(), 20_000n * ZEC); // the 7 ZEC coin mined at 150 is above the safe height (100): not yet
});

test('in a block: the pull skips coins from later in the same block, which then count once when read', async () => {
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

test('a failed pull is retried after the next block, and the extra reads stay on until it works', async () => {
  let n = 0;
  const { w, balance, block } = setup({ pull: async () => { if (n++ === 0) throw new Error('down'); return [utxo('py', 1, 'tX', 20_000, 90)]; } });
  await w.onMempool('a', tx('j7', [['fund', 0], ['px', 0]], [['tNEW', 8_000]]), 101);
  assert.equal(w.health().counts.pullErrors, 1);
  assert.equal(balance(), 0n);
  await block(101, ['j7']);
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

test('checkpoint and restore keep the joins, a pending pull and the extra-read height', async () => {
  let fail = true;
  const pull = async () => { if (fail) throw new Error('down'); return [utxo('py', 1, 'tX', 20_000, 90)]; };
  const a = setup({ pull });
  await a.w.onMempool('a', tx('j11', [['fund', 0], ['px', 0]], [['tNEW', 8_000]]), 101);
  const text = await a.w.checkpoint();
  const b = setup({ pull });
  const w2 = Watcher.restore(text, { engine: b.engine, chain: { getTransaction: async (t) => t, hasHistoryBefore: async () => false, getAddressUtxos: async () => pull() }, parse, agree: 2, utxos: [], emit: () => {} });
  assert.equal(b.engine.joined.get('tX'), 'w');
  fail = false;
  for (const host of ['a', 'b']) await w2.onBlock(host, 101, 'H101', ['cb101', 'j11']);
  let k = 'w'; while (b.engine.alias.has(k)) k = b.engine.alias.get(k)!;
  assert.equal(b.engine.clusters.get(k)!.balance, 20_000n * ZEC);
});
