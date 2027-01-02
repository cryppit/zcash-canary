// The watcher's side of the whale-drain tier: the candidate check runs before the engine moves the balance, the
// address's history is read only for a candidate (through the Chain port, capped), the alert goes out after that read
// without holding up anything else, and it follows the same status, drop and checkpoint paths as the other alerts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Watcher, type Chain, type HistoryTx } from '../src/watcher.ts';
import { initState, DEFAULTS, ZEC, type Alert, type ClusterSeed, type Watch } from '../src/engine.ts';
import type { Parsed } from '../src/txparse.ts';

const zat = (zec: string) => { const [w, f = ''] = zec.split('.'); return BigInt(w) * ZEC + BigInt(f.padEnd(8, '0')); };
// Fake transactions: the "hex" is a key into this table. HEIGHT: where a history transaction was mined.
const TX: Record<string, Parsed> = {};
const HEIGHT: Record<string, number> = {};
const tx = (txid: string, inputs: Array<[string, number]>, outputs: Array<[string | null, string]>, o: { expiry?: number; height?: number; shieldedIn?: bigint } = {}): string => {
  TX[txid] = { txid, version: 5, expiryHeight: o.expiry ?? 0,
    inputs: inputs.map(([prevTxid, prevIndex]) => ({ prevTxid, prevIndex, pq: false })),
    outputs: outputs.map(([address, zec], index) => ({ index, pq: false, value: zat(zec), script: null, address })),
    shieldedOut: 0n, shieldedIn: o.shieldedIn ?? 0n };
  if (o.height !== undefined) HEIGHT[txid] = o.height;
  return txid;
};
const parse = (hex: string) => { const p = TX[hex]; if (!p) throw new Error(`unknown ${hex}`); return p; };

// tA: a quiet holder of 20,000 ZEC in one coin, received at 50 from outside; it never sent before.
tx('fA', [['outside', 0]], [['tA', '20000']], { height: 50 });
// tB: a hot wallet shaped like the backtest's 2026 hot-wallet theft (numbers from the replay): 19,108.68849938 ZEC in three coins and
// thousands of sends before; the last earlier send moved about 1 ZEC.
tx('fB0', [['outside', 1]], [['tB', '102']], { height: 40 });
tx('eB1', [['fB0', 0]], [['tCUST1', '100'], ['tB', '1.99']], { height: 45 });
tx('fB1', [['outside', 2]], [['tB', '17201.77650816']], { height: 60 });
tx('fB2', [['outside', 3]], [['tB', '1905.93772422']], { height: 70 });
tx('eB2', [['eB1', 1]], [['tCUST2', '1.015633'], ['tB', '0.974267']], { height: 80 });
// tC: paid tDEST before.
tx('fC', [['outside', 4]], [['tC', '5000']], { height: 30 });
tx('eC', [['fC', 0]], [['tDEST', '10'], ['tC', '4989.9']], { height: 35 });

// tD: two coins of 20,000 ZEC on chain, only one of them in the watcher's index (a review case).
tx('fD1', [['outside', 5]], [['tD', '20000']], { height: 20 });
tx('fD2', [['outside', 6]], [['tD', '20000']], { height: 21 });

const HISTORY: Record<string, string[]> = { tA: ['fA'], tB: ['fB0', 'eB1', 'fB1', 'fB2', 'eB2'], tC: ['fC', 'eC'], tD: ['fD1', 'fD2'] };
const WATCH: Watch[] = [{ address: 'tA', cluster: 'tA' }, { address: 'tB', cluster: 'tB' }, { address: 'tC', cluster: 'tC' }, { address: 'tD', cluster: 'tD' }];
const seed = (cluster: string, zec: string): ClusterSeed => ({ cluster, balance: zat(zec), peak30d: zat(zec), medianDailyOutflow: 0n, dailyOutflowTxs: 0 });
const SEEDS = [seed('tA', '20000'), seed('tB', '19108.68849938'), seed('tC', '4989.9'), seed('tD', '20000')];
const UTXOS = [
  { txid: 'fA', index: 0, address: 'tA', value: zat('20000') },
  { txid: 'fB1', index: 0, address: 'tB', value: zat('17201.77650816') }, { txid: 'fB2', index: 0, address: 'tB', value: zat('1905.93772422') },
  { txid: 'eB2', index: 1, address: 'tB', value: zat('0.974267') },
  { txid: 'eC', index: 1, address: 'tC', value: zat('4989.9') },
  { txid: 'fD1', index: 0, address: 'tD', value: zat('20000') },
];

const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
interface Opts { noHistory?: boolean; fail?: boolean; hang?: boolean; wait?: Promise<void>; maxTxs?: number; maxMs?: number; throwOn?: Alert['rule'] }
function setup(o: Opts = {}) {
  const calls: Array<[string, number, number]> = [];
  const log: string[] = [];
  let inFlight = 0, maxInFlight = 0;
  const chain: Chain = {
    getTransaction: async (txid) => txid,
    hasHistoryBefore: async () => false,
    ...(o.noHistory ? {} : { addressHistory: (address: string, from: number, to: number): AsyncIterable<HistoryTx> => ({
      async *[Symbol.asyncIterator]() {
        calls.push([address, from, to]); inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (o.wait) await o.wait;
          if (o.hang) await new Promise(() => {});
          if (o.fail) throw new Error('no server answered');
          for (const t of HISTORY[address] ?? []) if (HEIGHT[t] >= from && HEIGHT[t] <= to) yield { height: HEIGHT[t], hex: t };
        } finally { inFlight--; }
      },
    }) }),
  };
  const alerts: Alert[] = [];
  const logged: string[] = [];
  let throwOn = o.throwOn;
  const opts = { engine: initState(DEFAULTS, WATCH, SEEDS), chain, parse, agree: 2, startHeight: 100, utxos: UTXOS,
    emit: (a: Alert) => { if (a.rule === throwOn) { throwOn = undefined; throw new Error('disk full'); } alerts.push(a); log.push(`${a.rule}:${a.status}`); },
    whale: { maxTxs: o.maxTxs, maxMs: o.maxMs ?? 2_000 }, log: (m: string) => logged.push(m) };
  const w = new Watcher(opts);
  const block = async (h: number, txids: string[], ww = w) => { for (const host of ['a', 'b']) await ww.onBlock(host, h, `H${h}`, [`cb${h}`, ...txids]); };
  return { w, alerts, calls, log, logged, block, opts, maxInFlight: () => maxInFlight };
}
const whale = (a: Alert[]) => a.filter((x) => x.rule === 'whale_drain');
const others = (a: Alert[]) => a.filter((x) => x.rule !== 'whale_drain' && !(x.rule === 'status' && x.refersTo?.includes(':whale_drain:')));

tx('dA', [['fA', 0]], [['tNEW', '19999.9999']]); // everything to a new address
tx('dB', [['fB1', 0]], [['tB', '4.05176944'], ['tTHIEF', '17197.72463872']]); // the theft's shape: 89.9995% of the balance
tx('dC', [['eC', 1]], [['tDEST', '4989.8999']]); // everything, to an address it paid before

test('a never-spent holder sending everything to a new address: whale drain, bunker shape, history read from 1 to the block before', async () => {
  const { w, alerts, calls, block } = setup();
  await block(101, ['dA']);
  await w.whaleSettled();
  assert.deepEqual(calls, [['tA', 1, 100]]);
  const [a] = whale(alerts);
  assert.deepEqual({ ...a, receipt: '' }, { id: 'dA:whale_drain:tA', rule: 'whale_drain', cluster: 'tA', height: 101, status: 'confirmed', sources: ['tA'],
    txids: ['dA'], amountZat: zat('19999.9999'), destination: 'fresh', shape: 'bunker', whaleReason: 'max_transfer', shareBp: 9_999, history: 'checked', balanceFrom: 'history', receipt: '' });
  assert.equal(alerts.at(-1), a); // after the current rules' alerts for the same transaction
});

test('the backtest theft\'s shape: 89.9995% to a new address in 2 outputs, with normal sends before, is a whitehat split with the theft shape', async () => {
  const { w, alerts, block } = setup();
  await block(101, ['dB']);
  await w.whaleSettled();
  const [a] = whale(alerts);
  assert.deepEqual([a.shape, a.whaleReason, a.shareBp, a.history, a.amountZat, a.destination], ['theft', 'whitehat_split', 8_999, 'checked', zat('17197.72463872'), 'fresh']);
});

test('the current rules\' alerts are the same with and without the new tier', async () => {
  for (const t of ['dA', 'dB', 'dC']) {
    const on = setup(), off = setup({ noHistory: true });
    await on.block(101, [t]); await on.w.whaleSettled();
    await off.block(101, [t]); await off.w.whaleSettled();
    assert.deepEqual(others(on.alerts), off.alerts, t);
    assert.ok(off.alerts.length > 0, t);
    assert.deepEqual(off.calls, []); // a chain without addressHistory has no whale tier (like pulls, the backtest has none)
  }
});

test('a destination the address paid before gives no whale drain (the history was read)', async () => {
  const { w, alerts, calls, block } = setup();
  await block(101, ['dC']);
  await w.whaleSettled();
  assert.deepEqual(calls, [['tC', 1, 100]]);
  assert.deepEqual(whale(alerts), []);
});

test('a history that cannot be read still gives the alert, marked unchecked, with no shape', async () => {
  for (const o of [{ fail: true }, { hang: true, maxMs: 30 }, { maxTxs: 4 }] as Opts[]) { // tB has 5 history transactions
    const { w, alerts, block } = setup(o);
    await block(101, ['dB']);
    await w.whaleSettled();
    const [a] = whale(alerts);
    assert.deepEqual([a?.history, a?.shape, a?.whaleReason, a?.balanceFrom], ['unchecked', undefined, 'whitehat_split', 'coins'], JSON.stringify(o));
  }
  const exact = setup({ maxTxs: 5 }); // exactly the cap is read in full
  await exact.block(101, ['dB']); await exact.w.whaleSettled();
  assert.equal(whale(exact.alerts)[0].history, 'checked');
});

test('a slow history read holds up nothing: the current rules\' alerts and later blocks go through first', async () => {
  const g = gate();
  const { w, log, block } = setup({ wait: g.p });
  await block(101, ['dA']);
  await block(102, ['dB']); // the next block is read while the first history read is still waiting
  assert.ok(log.length >= 2 && !log.some((l) => l.startsWith('whale_drain')), log.join());
  g.open();
  await w.whaleSettled();
  assert.deepEqual(log.filter((l) => l.startsWith('whale_drain')), ['whale_drain:confirmed', 'whale_drain:confirmed']);
});

test('history reads run one at a time', async () => {
  const g = gate();
  const s = setup({ wait: g.p });
  await s.block(101, ['dA', 'dB']);
  g.open();
  await s.w.whaleSettled();
  assert.equal(whale(s.alerts).length, 2);
  assert.equal(s.maxInFlight(), 1);
});

test('mempool then block: one whale alert, one history read, then the usual "confirmed"', async () => {
  const { w, alerts, calls, block } = setup();
  await w.onMempool('a', 'dA', 101);
  await w.whaleSettled();
  await w.onMempool('b', 'dA', 101);
  await block(101, ['dA']);
  await w.whaleSettled();
  assert.deepEqual(calls.length, 1);
  assert.deepEqual(alerts.filter((a) => a.id.startsWith('dA:whale_drain')).map((a) => [a.rule, a.status]),
    [['whale_drain', 'mempool'], ['status', 'confirmed']]);
  assert.equal(alerts.find((a) => a.rule === 'status' && a.refersTo === 'dA:whale_drain:tA')?.id, 'dA:whale_drain:tA:confirmed');
});

test('mined while its history is still being read: the alert goes out once, already confirmed', async () => {
  const g = gate();
  const { w, alerts, block } = setup({ wait: g.p });
  await w.onMempool('a', 'dA', 101);
  await block(101, ['dA']);
  g.open();
  await w.whaleSettled();
  assert.deepEqual(alerts.filter((a) => a.id.startsWith('dA:whale_drain')).map((a) => [a.rule, a.status]), [['whale_drain', 'confirmed']]);
});

test('a mempool whale drain that expires unmined is reported dropped, like the others', async () => {
  tx('dA2', [['fA', 0]], [['tNEW2', '19999.9999']], { expiry: 102 });
  const { w, alerts, block } = setup();
  await w.onMempool('a', 'dA2', 101);
  await w.whaleSettled();
  await block(101, []); await block(102, []);
  assert.deepEqual(alerts.filter((a) => a.txids.includes('dA2')).map((a) => [a.rule, a.status]),
    [['first_move', 'mempool'], ['drain', 'mempool'], ['whale_drain', 'mempool'], ['status', 'dropped'], ['status', 'dropped'], ['status', 'dropped']]);
});

test('a checkpoint taken while a history read is pending: the restored watcher reads it again and alerts once', async () => {
  const straight = setup();
  await straight.w.onMempool('a', 'dA', 101);
  await straight.w.whaleSettled();
  await straight.block(101, ['dA']);

  const never = gate(); // the first process stops before its read returns (its own late "unchecked" goes nowhere here)
  const s1 = setup({ wait: never.p, maxMs: 300 });
  await s1.w.onMempool('a', 'dA', 101);
  const saved = await s1.w.checkpoint();
  const resumed = [...s1.alerts];
  const s2 = setup();
  const w2 = Watcher.restore(saved, { ...s2.opts, emit: (a: Alert) => resumed.push(a) });
  await w2.whaleSettled();
  await w2.onMempool('b', 'dA', 101); // re-sent after the restart: nothing new
  await s2.block(101, ['dA'], w2);
  await w2.whaleSettled();
  assert.deepEqual(resumed.map((a) => a.id), straight.alerts.map((a) => a.id));
  assert.deepEqual(s2.calls, [['tA', 1, 100]]);
});

test('a checkpoint after the alert round-trips: the restored watcher confirms it and reads nothing again', async () => {
  const s1 = setup();
  await s1.w.onMempool('a', 'dA', 101);
  await s1.w.whaleSettled();
  const saved = await s1.w.checkpoint();
  const s2 = setup();
  const w2 = Watcher.restore(saved, { ...s2.opts, emit: (a: Alert) => s1.alerts.push(a) });
  assert.equal(await w2.checkpoint(), saved);
  await s2.block(101, ['dA'], w2);
  await w2.whaleSettled();
  assert.deepEqual(s2.calls, []);
  assert.deepEqual(s1.alerts.filter((a) => a.id.startsWith('dA:whale_drain')).map((a) => a.id), ['dA:whale_drain:tA', 'dA:whale_drain:tA:confirmed']);
});

test('the shielded pool counts as one output and as a new destination (the 16,114 ZEC shielding on the replayed day)', async () => {
  tx('sA', [['fA', 0]], [], { shieldedIn: zat('19999.9999') });
  const { w, alerts, block } = setup();
  await block(101, ['sA']);
  await w.whaleSettled();
  const [a] = whale(alerts);
  assert.deepEqual([a.destination, a.shape, a.whaleReason, a.shareBp], ['shielded', 'bunker', 'max_transfer', 9_999]);
});

// Review of 2 Jan 2027: the balance for rules 2 and 4 is the history's, as filter-v2; the coin count only pre-filters.
tx('depA', [['outside', 7]], [['tA', '100']]);
test('a deposit earlier in the same block: judged on the history up to the block before, 9,999 bp bunker (was 9,950, missed)', async () => {
  const { w, alerts, block } = setup();
  await block(101, ['depA', 'dA']);
  await w.whaleSettled();
  const [a] = whale(alerts);
  assert.deepEqual([a?.shareBp, a?.whaleReason, a?.shape, a?.balanceFrom], [9_999, 'max_transfer', 'bunker', 'history']);
});

tx('dD', [['fD1', 0]], [['tNEWD', '19999.9999']]);
test('the index holding one of two coins: the history says 50% of the balance, so no whale drain (was 9,999 bp bunker)', async () => {
  const { w, alerts, calls, block } = setup();
  await block(101, ['dD']);
  await w.whaleSettled();
  assert.deepEqual(calls, [['tD', 1, 100]]);
  assert.deepEqual(whale(alerts), []);
});

test('dropped before its history read ends: no whale alert (and so no push)', async () => {
  tx('dA3', [['fA', 0]], [['tNEW3', '19999.9999']], { expiry: 102 });
  const g = gate();
  const { w, alerts, block } = setup({ wait: g.p });
  await w.onMempool('a', 'dA3', 101);
  await block(101, []); await block(102, []);
  g.open();
  await w.whaleSettled();
  assert.deepEqual(alerts.filter((a) => a.txids.includes('dA3')).map((a) => [a.rule, a.status]),
    [['first_move', 'mempool'], ['drain', 'mempool'], ['status', 'dropped'], ['status', 'dropped']]);
});

test('its record forgotten meanwhile: the status the watcher last knew (confirmed gives the alert, dropped gives none)', async () => {
  for (const [end, want] of [['confirmed', [['whale_drain', 'confirmed']]], ['dropped', []]] as const) {
    const t = tx(`dA4${end}`, [['fA', 0]], [['tNEW4', '19999.9999']], { expiry: 102 });
    const g = gate();
    const { w, alerts, block, opts } = setup({ wait: g.p });
    await w.onMempool('a', t, 101);
    if (end === 'confirmed') await block(101, [t]); else { await block(101, []); await block(102, []); }
    opts.engine.seen.delete(t); // as forget() does two days on
    g.open();
    await w.whaleSettled();
    assert.deepEqual(whale(alerts).map((a) => [a.rule, a.status]), want, end);
  }
});

test('an alert that fails to go out is logged, counted, and kept for the next start; it is not lost silently', async () => {
  const { w, alerts, logged, block, opts } = setup({ throwOn: 'whale_drain' });
  await block(101, ['dA']);
  await w.whaleSettled();
  assert.deepEqual(whale(alerts), []);
  assert.equal(w.health().counts.whaleErrors, 1);
  assert.ok(logged.some((m) => m.includes('dA') && m.includes('disk full')), logged.join());
  const again: Alert[] = [];
  const w2 = Watcher.restore(await w.checkpoint(), { ...opts, emit: (a: Alert) => again.push(a) });
  await w2.whaleSettled();
  assert.deepEqual(whale(again).map((a) => [a.id, a.status]), [['dA:whale_drain:tA', 'confirmed']]);
});
