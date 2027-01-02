// The whale-drain tier's pure parts (zeckzodel's filter, forum t/60424 posts 25-31): the candidate check of rules 1-4
// on what the watcher already knows, the judge of rules 5-6 on the address's history, and the ledger built from that
// history alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initState, DEFAULTS, ZEC, type Tx, type Watch } from '../src/engine.ts';
import { whaleCandidate, whaleJudge, whaleAlert, ledger, Ledger, WHALE, type Send } from '../src/whale.ts';
import type { Parsed } from '../src/txparse.ts';

const watches: Watch[] = [{ address: 'tA', cluster: 'tA' }, { address: 'tB', cluster: 'tB' }];
const state = () => initState(DEFAULTS, watches, [
  { cluster: 'tA', balance: 20_000n * ZEC, peak30d: 20_000n * ZEC, medianDailyOutflow: 0n, dailyOutflowTxs: 0 },
  { cluster: 'tB', balance: 5_000n * ZEC, peak30d: 5_000n * ZEC, medianDailyOutflow: 0n, dailyOutflowTxs: 0 },
]);
const zat = (zec: string) => { const [w, f = ''] = zec.split('.'); return BigInt(w) * ZEC + BigInt(f.padEnd(8, '0')); };
type Out = Tx['outputs'][number];
const to = (address: string | null, zec: string, o: Partial<Out> = {}): Out => ({ address, pool: 'transparent', value: zat(zec), fresh: true, ...o });
const shielded = (zec: string): Out => ({ address: null, pool: 'ironwood', value: zat(zec), fresh: false });
const spend = (outputs: Out[], o: { from?: string[]; shieldedOut?: bigint; seen?: Tx['seen'] } = {}): Tx => ({
  txid: 'tx1', height: 500, seen: o.seen ?? 'block', shieldedOut: o.shieldedOut ?? 0n, outputs,
  inputs: (o.from ?? ['tA']).map((address) => ({ address, value: 1n })) });
/** Facts the watcher supplies: every input read, no PQ input, and A's balance just before. */
const facts = (balanceZec: string, o: { inputsRead?: boolean; pqInputs?: boolean } = {}) =>
  ({ inputsRead: o.inputsRead ?? true, pqInputs: o.pqInputs ?? false, balanceOf: () => zat(balanceZec) });
const check = (balanceZec: string, outputs: Out[], o: Parameters<typeof spend>[1] = {}) => whaleCandidate(state(), spend(outputs, o), facts(balanceZec));

test('rule 2: 999.99 ZEC before is not a whale; 1,000 ZEC is', () => {
  assert.equal(check('999.99', [to('tNEW', '999.99')]), null);
  const c = check('1000', [to('tNEW', '1000')]);
  assert.equal(c?.whaleReason, 'max_transfer');
  assert.equal(c?.shareBp, 10_000);
  assert.equal(WHALE.minBalance, 1_000n * ZEC);
});

test('rule 3: at most 2 outputs, the value going into the shielded pool counting as one', () => {
  assert.equal(check('10000', [to('tNEW', '9995'), to('tA', '2'), to('tX', '1')]), null);
  assert.equal(check('10000', [to('tNEW', '9995'), to('tA', '2'), shielded('1')]), null); // the shielded output is the third
  const c = check('10000', [shielded('9995'), to('tA', '4.9')]);
  assert.equal(c?.destination, 'shielded');
  assert.equal(c?.to, null);
  assert.equal(c?.amountZat, zat('9995'));
});

test('rule 4: 9,989 basis points is not enough, 9,990 is; basis points round down', () => {
  assert.equal(check('10000', [to('tNEW', '9989')]), null);
  assert.equal(check('10000', [to('tNEW', '9989.9999')]), null); // 9,989.999 bp rounds down to 9,989
  const c = check('10000', [to('tNEW', '9990')]);
  assert.deepEqual([c?.whaleReason, c?.shareBp], ['max_transfer', 9_990]);
});

test('rule 4 band: 8,990 up to (not including) 9,000 basis points is the whitehat split', () => {
  assert.equal(check('10000', [to('tNEW', '8989')]), null);
  assert.deepEqual([check('10000', [to('tNEW', '8990')])?.whaleReason, check('10000', [to('tNEW', '8990')])?.shareBp], ['whitehat_split', 8_990]);
  const top = check('10000', [to('tNEW', '8999.9999')]);
  assert.deepEqual([top?.whaleReason, top?.shareBp], ['whitehat_split', 8_999]);
  assert.equal(check('10000', [to('tNEW', '9000')]), null);
  assert.equal(check('10000', [to('tNEW', '9500')]), null); // between the band and 99.9%
});

test('the dominant output is the largest; when it is the address itself there is no candidate', () => {
  // The real case (replayed day): a large wallet pays 10% and keeps 89.99% as change, inside the band.
  assert.equal(check('100000', [to('tNEW', '10000'), to('tA', '89990', { fresh: false })]), null);
  assert.equal(check('10000', [to('tA', '9999', { fresh: false })]), null);
});

test('rule 1: inputs from two addresses are never a candidate, even when both are watched', () => {
  assert.equal(check('10000', [to('tNEW', '9999')], { from: ['tA', 'tB'] }), null);
  assert.equal(check('10000', [to('tNEW', '9999')], { from: ['tA', 'tA'] })?.address, 'tA'); // two coins of one address
});

test('rule 1: a PQ input, an input not read, or shielded value going in is not a candidate', () => {
  const s = state();
  const t = spend([to('tNEW', '9999')]);
  assert.equal(whaleCandidate(s, t, facts('10000', { pqInputs: true })), null);
  assert.equal(whaleCandidate(s, t, facts('10000', { inputsRead: false })), null);
  assert.equal(whaleCandidate(s, { ...t, shieldedOut: 1n }, facts('10000')), null);
  assert.equal(whaleCandidate(s, { ...t, inputs: [] }, facts('10000')), null);
  assert.equal(whaleCandidate(s, { ...t, inputs: [{ address: 'tUNWATCHED', value: 1n }] }, facts('10000')), null);
});

test('the balance is asked for only once rules 1 and 3 pass (it sums the address\'s coins)', () => {
  let asked = 0;
  const f = { inputsRead: true, pqInputs: false, balanceOf: (a: string) => { asked++; assert.equal(a, 'tA'); return zat('10000'); } };
  whaleCandidate(state(), spend([to('tNEW', '1'), to('tX', '1'), to('tY', '1')]), f);
  whaleCandidate(state(), spend([to('tNEW', '1')], { from: ['tA', 'tB'] }), f);
  assert.equal(asked, 0);
  whaleCandidate(state(), spend([to('tNEW', '9999')]), f);
  assert.equal(asked, 1);
});

test('the candidate carries what the alert needs: address, unit, amount, destination, share, reason', () => {
  const c = check('20000', [to('tNEW', '19999.9'), to('tA', '0.0999')], { seen: 'mempool' })!;
  assert.deepEqual(c, { txid: 'tx1', height: 500, seen: 'mempool', address: 'tA', cluster: 'tA', balance: zat('20000'),
    amountZat: zat('19999.9'), to: 'tNEW', destination: 'fresh', shareBp: 9_999, whaleReason: 'max_transfer' });
  assert.equal(check('20000', [to('tKNOWN', '19999.9', { fresh: false })])?.destination, 'known');
});

const send = (net: string, height: number, ...dest: string[]): Send => ({ txid: `s${height}`, height, net: zat(net), to: new Set(dest) });
const cand = (dest: string | null) => ({ address: 'tA', to: dest });

test('rule 5: a destination the address paid before, at any time in its history, is not a whale drain', () => {
  assert.equal(whaleJudge(cand('tOLD'), [send('5', 10, 'tOLD'), send('3', 20, 'tX')]), null);
  assert.equal(whaleJudge(cand('tNEW'), [send('5', 10, 'tOLD'), send('3', 20, 'tX')]), 'theft');
  assert.equal(whaleJudge(cand(null), [send('5', 10, 'tOLD')]), 'theft'); // the shielded pool is never a known destination
});

test('rule 6: no earlier send is the bunker shape; a last send over 0.01 ZEC is the theft shape; 0.01 ZEC or less is neither', () => {
  assert.equal(whaleJudge(cand('tNEW'), []), 'bunker');
  assert.equal(whaleJudge(cand('tNEW'), [send('0.02', 10, 'tX')]), 'theft');
  assert.equal(whaleJudge(cand('tNEW'), [send('0.01', 10, 'tX')]), null);
  assert.equal(whaleJudge(cand('tNEW'), [send('900', 5, 'tY'), send('0.01', 10, 'tX')]), null); // the last send decides
  assert.equal(whaleJudge(cand('tNEW'), [send('0.001', 5, 'tY'), send('0.02', 10, 'tX')]), 'theft');
  assert.equal(WHALE.residue, ZEC / 100n);
});

// History transactions for the ledger: "hex" is the Parsed itself here.
const P = (txid: string, inputs: Array<[string, number]>, outputs: Array<[string | null, string]>): Parsed => ({ txid, version: 5, expiryHeight: 0,
  inputs: inputs.map(([prevTxid, prevIndex]) => ({ prevTxid, prevIndex, pq: false })),
  outputs: outputs.map(([address, zec], index) => ({ index, pq: false, value: zat(zec), script: null, address })), shieldedOut: 0n, shieldedIn: 0n });

test('the ledger is built from the history alone: balance, and each send\'s net, height and destinations', () => {
  const h = [
    { height: 10, parsed: P('f1', [['x', 0]], [['tA', '100'], ['tZ', '1']]) },                    // received 100
    { height: 12, parsed: P('f2', [['x', 1]], [['tA', '50']]) },                                  // received 50
    { height: 20, parsed: P('s1', [['f1', 0]], [['tP', '30'], ['tA', '69.9'], [null, '0.05']]) }, // sent 30.1 net
    { height: 30, parsed: P('s2', [['s1', 1], ['f2', 0]], [['tQ', '119.8']]) },                  // sent everything
  ];
  const L = ledger('tA', h);
  assert.equal(L.balance, 0n);
  assert.deepEqual(L.sends.map((s) => [s.txid, s.height, s.net, [...s.to]]), [
    ['s1', 20, zat('30.1'), ['tP']], ['s2', 30, zat('119.9'), ['tQ']]]);
  // Out of order by height: ledger() sorts (stable within a height), as hist.ts does; Ledger.add refuses.
  assert.deepEqual(ledger('tA', [h[2], h[0], h[3], h[1]]).sends.map((s) => s.txid), ['s1', 's2']);
  const inc = new Ledger('tA');
  inc.add(h[1].height, h[1].parsed);
  assert.throws(() => inc.add(h[0].height, h[0].parsed), /order/);
});

test('whaleAlert: a whale_drain alert in the existing format, registered with its transaction for later status updates', () => {
  const s = state();
  const t = spend([to('tNEW', '19999.9')], { seen: 'mempool' });
  s.seen.set(t.txid, { status: 'mempool', alerts: ['tx1:first_move:tA'], effects: [] });
  const c = whaleCandidate(s, t, facts('20000'))!;
  const a = whaleAlert(s, c, { history: 'checked', shape: 'bunker' });
  assert.deepEqual({ ...a, receipt: '' }, { id: 'tx1:whale_drain:tA', rule: 'whale_drain', cluster: 'tA', height: 500, status: 'mempool',
    sources: ['tA'], txids: ['tx1'], amountZat: zat('19999.9'), destination: 'fresh', shape: 'bunker', whaleReason: 'max_transfer', shareBp: 9_999,
    history: 'checked', receipt: '' });
  assert.match(a.receipt, /^[0-9a-f]{64}$/);
  assert.deepEqual(s.seen.get('tx1')!.alerts, ['tx1:first_move:tA', 'tx1:whale_drain:tA']);
  // Unchecked: no shape; a different receipt. A transaction confirmed meanwhile gives a confirmed alert.
  s.seen.get('tx1')!.status = 'confirmed';
  const u = whaleAlert(s, { ...c, txid: 'tx1' }, { history: 'unchecked' });
  assert.equal(u.status, 'confirmed');
  assert.equal(u.shape, undefined);
  assert.equal(u.history, 'unchecked');
  assert.notEqual(u.receipt, a.receipt);
});

test('the rule settings are unchanged, so checkpoints and the current rules\' receipts stay valid', () => {
  assert.equal(initState(DEFAULTS, [], []).configHash, '97b180fc03c359f1e57e1b7851eb899a4e58a6a886128a4340e4f6929cbb6f41');
});
