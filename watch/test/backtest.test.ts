import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replay, type Case } from '../src/backtest.ts';
import type { Chain } from '../src/watcher.ts';
import type { Parsed } from '../src/txparse.ts';
import { ZEC } from '../src/engine.ts';

const TX: Record<string, Parsed> = {};
const mk = (txid: string, inputs: Array<[string, number]>, outputs: Array<[string, number]>) => {
  TX[txid] = { txid, version: 5, expiryHeight: 0, shieldedOut: 0n, shieldedIn: 0n,
    inputs: inputs.map(([prevTxid, prevIndex]) => ({ prevTxid, prevIndex, pq: false })),
    outputs: outputs.map(([address, zec], index) => ({ index, pq: false, value: BigInt(zec) * ZEC, script: null, address })) };
};
// A hot wallet funded earlier (f0: 20,000 ZEC), a 1 ZEC probe to a fresh address, then the drain to it.
mk('f0', [['older', 0]], [['tHOT', 20_000]]);
mk('probe', [['f0', 0]], [['tTHIEF', 1], ['tHOT', 19_998]]);
mk('theft', [['probe', 1]], [['tTHIEF', 19_997]]);
const chain: Chain = { getTransaction: async (t) => t, hasHistoryBefore: async (a) => a !== 'tTHIEF' };
const parse = (h: string) => TX[h];

const c: Case = { id: 'x', watch: [{ address: 'tHOT', cluster: 'hot' }],
  txs: [{ txid: 'probe', height: 100, role: 'probe' }, { txid: 'theft', height: 165, role: 'first-move' }] };

test('replay seeds the source from the case transactions\' own inputs and reports whether the first move alerted', async () => {
  const r = await replay(c, chain, parse);
  assert.deepEqual(r.seededUtxos, [{ txid: 'f0', index: 0, address: 'tHOT', value: 20_000n * ZEC }]);
  assert.deepEqual(r.alerts.map((a) => a.rule), ['warning', 'first_move', 'drain']); // a quiet wallet's probe is listed
  assert.equal(r.firstMove?.txid, 'theft');
  assert.equal(r.firstMove?.alerted, true);
  assert.equal(r.alerts[1].probeTxid, 'probe'); // and the first move cites it
});

test('the seed balance comes from the case when given, else from the seeded coins (and says so)', async () => {
  const r1 = await replay({ ...c, balanceBeforeZat: { hot: (50_000n * ZEC).toString() } }, chain, parse);
  assert.equal(r1.seedBalance.hot, 50_000n * ZEC);
  assert.equal(r1.notes.length, 0);
  const r2 = await replay(c, chain, parse);
  assert.equal(r2.seedBalance.hot, 20_000n * ZEC);
  assert.match(r2.notes.join(' '), /hot: balance before not given/);
});
