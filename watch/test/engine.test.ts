import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, dropped, initState, DEFAULTS, ZEC, type Tx, type Watch, type ClusterSeed, type Alert } from '../src/engine.ts';

// Watched units. Live, every address is its own unit (no owner names); the engine still nets change across a unit's
// addresses, which the two-address units here exercise.
const watches: Watch[] = [
  { address: 'tEX1', cluster: 'exA' },
  { address: 'tEX2', cluster: 'exA' },
  { address: 'tWHALE', cluster: 'whale' },
  { address: 'tWCHANGE', cluster: 'whale' },
  { address: 'tSMALL', cluster: 'small' },
  { address: 'tHOT', cluster: 'hot' },
];
const seeds: ClusterSeed[] = [
  { cluster: 'exA', balance: 100_000n * ZEC, peak30d: 100_000n * ZEC, medianDailyOutflow: 500n * ZEC, dailyOutflowTxs: 2 },
  { cluster: 'whale', balance: 1_000_000n * ZEC, peak30d: 1_000_000n * ZEC, medianDailyOutflow: 5_000n * ZEC, dailyOutflowTxs: 1 },
  { cluster: 'small', balance: 20n * ZEC, peak30d: 20n * ZEC, medianDailyOutflow: 0n, dailyOutflowTxs: 0 },
  { cluster: 'hot', balance: 500_000n * ZEC, peak30d: 500_000n * ZEC, medianDailyOutflow: 50_000n * ZEC, dailyOutflowTxs: 100, busiestHour: 5_000n * ZEC },
];
const fresh = () => initState(DEFAULTS, watches, seeds);

let n = 0;
/** A transparent spend from `from` of `amount` ZEC: pays `to` (fresh unless said otherwise), change back to `change`. */
function send(from: string, amountZec: number | bigint, to: string, height: number, o: { change?: string; changeZec?: number; fresh?: boolean; seen?: 'mempool' | 'block'; pool?: Tx['outputs'][number]['pool'] } = {}): Tx {
  const amount = BigInt(Math.round(Number(amountZec) * 1e8));
  const changeZat = BigInt(Math.round((o.changeZec ?? 0) * 1e8));
  const outputs: Tx['outputs'] = [{ address: o.pool && o.pool !== 'transparent' && o.pool !== 'pq' ? null : to, pool: o.pool ?? 'transparent', value: amount, fresh: o.fresh ?? true }];
  if (changeZat > 0n) outputs.push({ address: o.change ?? from, pool: 'transparent', value: changeZat, fresh: false });
  return { txid: `tx${++n}`, height, seen: o.seen ?? 'block', inputs: [{ address: from, value: amount + changeZat }], outputs, shieldedOut: 0n };
}
const rules = (a: Alert[]) => a.map((x) => x.rule);

test('change sent back to the same cluster is not an outflow', () => {
  const s = fresh();
  assert.deepEqual(apply(s, send('tWHALE', 100, 'tX', 100, { change: 'tWCHANGE', changeZec: 4_900, fresh: false })), []);
  assert.equal(s.clusters.get('whale')!.balance, 1_000_000n * ZEC - 100n * ZEC); // 100 left the cluster, not 5,000
});

test('below the floor nothing fires, even a 99% drain of a small wallet', () => {
  const s = fresh();
  assert.deepEqual(apply(s, send('tSMALL', 19.8, 'tX', 100)), []);
  assert.deepEqual(apply(s, send('tWHALE', 999, 'tY', 101)), []); // the floor is 1,000
});

test('one floor for every address: 1,000 ZEC, with no exchange or label split', () => {
  // A quiet holder (no usual outflow), so only the floor decides; a busy wallet's routine is covered by its own tests.
  const s = initState(DEFAULTS, [{ address: 'tHOLD', cluster: 'tHOLD' }], [{ cluster: 'tHOLD', balance: 1_000_000n * ZEC, peak30d: 1_000_000n * ZEC, medianDailyOutflow: 0n, dailyOutflowTxs: 0 }]);
  assert.deepEqual(rules(apply(s, send('tHOLD', 999.99, 'tY', 100))), []);
  assert.deepEqual(rules(apply(s, send('tHOLD', 1_000, 'tY2', 101))), ['first_move']);
  assert.equal(DEFAULTS.floor, 1_000n * ZEC);
});

test('first move: carries the source, txid, amount, share of peak and destination class', () => {
  const s = fresh();
  const tx = send('tEX1', 1_500, 'tNEW', 100);
  const [a] = apply(s, tx);
  assert.equal(a.rule, 'first_move');
  assert.equal(a.cluster, 'exA');
  assert.deepEqual(a.sources, ['tEX1']);
  assert.deepEqual(a.txids, [tx.txid]);
  assert.equal(a.amountZat, 1_500n * ZEC);
  assert.equal(a.fractionOfPeak, 0.015);
  assert.equal(a.destination, 'fresh');
  assert.equal(a.status, 'confirmed');
  assert.match(a.receipt, /^[0-9a-f]{64}$/);
});

test('above the floor but meaningless for the wallet (routine size, known destination) stays quiet', () => {
  const s = fresh();
  assert.deepEqual(apply(s, send('tHOT', 3_000, 'tCUSTOMER', 100, { fresh: false })), []);
});

test('probe-then-drain pattern: a probe to a fresh address warns, and the drain 27 minutes later still alerts and cites it', () => {
  const s = fresh();
  const probe = send('tWHALE', 0.5, 'tTHIEF', 100);
  assert.deepEqual(rules(apply(s, probe)), ['warning']);
  const [a] = apply(s, send('tWHALE', 50_000, 'tTHIEF', 165, { fresh: false }));
  assert.equal(a.rule, 'first_move');
  assert.equal(a.probeTxid, probe.txid);
  assert.equal(a.destination, 'probed');
});

test('incident: follow-ups re-alert only when the running total crosses the next band; a new window opens a new incident', () => {
  const s = fresh();
  const first = apply(s, send('tEX1', 1_500, 'tA', 100));
  assert.deepEqual(rules(first), ['first_move']);
  assert.deepEqual(apply(s, send('tEX1', 2_000, 'tB', 120)), []);           // 3,500: still band 1,000
  const esc = apply(s, send('tEX2', 7_000, 'tC', 130));                       // 10,500: crosses 10,000
  assert.deepEqual(rules(esc), ['escalation']);
  assert.equal(esc[0].incident, first[0].incident);
  assert.equal(esc[0].cumulativeZat, 10_500n * ZEC);
  assert.deepEqual(apply(s, send('tEX1', 100, 'tD', 140)), []);
  const later = apply(s, send('tEX1', 1_500, 'tE', 100 + DEFAULTS.incidentBlocks + 1));
  assert.deepEqual(rules(later), ['first_move']);
  assert.notEqual(later[0].incident, first[0].incident);
});

test('share-of-peak bands escalate too (25 / 50 / 90 %)', () => {
  const s = fresh();
  assert.deepEqual(rules(apply(s, send('tEX1', 26_000, 'tA', 100))), ['first_move']); // 26%: bands 10k and 25% at once
  const esc = apply(s, send('tEX1', 25_000, 'tB', 101));                                 // 51%
  assert.deepEqual(rules(esc), ['escalation']);
  assert.equal(esc[0].band, '50%');
});

test('a move split into sub-floor pieces fires once the rolling sum crosses the floor, listing every piece', () => {
  const s = fresh();
  const pieces = [1, 2, 3, 4].map((i) => send('tEX1', 300, `tP${i}`, 100 + i));
  const out = pieces.map((p) => apply(s, p));
  assert.deepEqual(out.slice(0, 3), [[], [], []]);
  assert.equal(out[3][0].rule, 'first_move');
  assert.deepEqual(out[3][0].txids, pieces.map((p) => p.txid));
  assert.equal(out[3][0].amountZat, 1_200n * ZEC);
});

test('a dust flood arms nothing: the real outflow after it still alerts', () => {
  const s = fresh();
  for (let i = 0; i < 50; i++) apply(s, send('tWHALE', 0.0001, `tDUST${i}`, 100, { fresh: false }));
  assert.deepEqual(rules(apply(s, send('tWHALE', 300_000, 'tGO', 101))), ['first_move']); // dust doesn't count toward a burst either
});

test('seen in the mempool, then confirmed: one alert, then a status update, no duplicate', () => {
  const s = fresh();
  const m = send('tEX1', 1_500, 'tNEW', 100, { seen: 'mempool' });
  const [a] = apply(s, m);
  assert.equal(a.status, 'mempool');
  const upd = apply(s, { ...m, seen: 'block', height: 101 });
  assert.deepEqual(upd.map((u) => [u.rule, u.status, u.refersTo]), [['status', 'confirmed', a.id]]);
});

test('a mempool transaction that expires unmined is reported dropped and its outflow is undone', () => {
  const s = fresh();
  const m = send('tEX1', 1_500, 'tNEW', 100, { seen: 'mempool' });
  const [a] = apply(s, m);
  const d = dropped(s, m.txid);
  assert.deepEqual(d.map((u) => [u.rule, u.status, u.refersTo]), [['status', 'dropped', a.id]]);
  assert.equal(s.clusters.get('exA')!.balance, 100_000n * ZEC);
  assert.deepEqual(rules(apply(s, send('tEX1', 1_500, 'tNEW2', 102))), ['first_move']); // the incident went with it
});

test('drain: a cluster falling 90% toward zero within an hour', () => {
  const s = fresh();
  const out = [...apply(s, send('tEX1', 60_000, 'tA', 100)), ...apply(s, send('tEX2', 31_000, 'tB', 150))];
  assert.deepEqual(rules(out), ['first_move', 'escalation', 'drain']);
});

test('burst: many outflows in 15 minutes against a quiet baseline', () => {
  const s = fresh();
  const out = [0, 1, 2, 3, 4].flatMap((i) => apply(s, send('tWHALE', 600, `tB${i}`, 100 + i)));
  assert.ok(rules(out).includes('burst'));
  assert.equal(rules(out).filter((r) => r === 'burst').length, 1);
});

test('deshield: a large exit from the shielded pool onto a fresh address; its next hop raises nothing more', () => {
  const s = fresh();
  const land: Tx = { txid: 'dsh1', height: 100, seen: 'block', inputs: [], outputs: [{ address: 'tLAND', pool: 'transparent', value: 47_501n * ZEC, fresh: true }], shieldedOut: 47_502n * ZEC };
  const [a] = apply(s, land);
  assert.equal(a.rule, 'deshield');
  assert.equal(a.amountZat, 47_501n * ZEC);
  const hop: Tx = { txid: 'dsh2', height: 140, seen: 'block', inputs: [{ address: 'tLAND', value: 47_501n * ZEC }], outputs: [{ address: 'tHOT', pool: 'transparent', value: 47_500n * ZEC, fresh: false }], shieldedOut: 0n };
  assert.deepEqual(apply(s, hop), []); // no "reached an exchange": the feed names no owners
});

test('the deshield floor is 1,000 ZEC too', () => {
  const s = fresh();
  const land: Tx = { txid: 'dsh3', height: 100, seen: 'block', inputs: [], outputs: [{ address: 'tLAND2', pool: 'transparent', value: 1_000n * ZEC, fresh: true }], shieldedOut: 1_001n * ZEC };
  assert.deepEqual(rules(apply(s, land)), ['deshield']);
});

test('look-alike dust: a tiny deposit from an address mimicking one the cluster paid before goes on the warning list', () => {
  const s = fresh();
  apply(s, send('tWHALE', 3, 't1AbCdLEGITxxxxxWxYz', 100, { fresh: false }));
  const dust: Tx = { txid: 'poison', height: 110, seen: 'block', inputs: [{ address: 't1AbCdFAKEyyyyyyWxYz', value: 1000n }], outputs: [{ address: 'tWHALE', pool: 'transparent', value: 1000n, fresh: false }], shieldedOut: 0n };
  const [a] = apply(s, dust);
  assert.equal(a.rule, 'warning');
  assert.equal(a.reason, 'lookalike');
});

test('post-quantum transparent inputs count like transparent ones', () => {
  const s = fresh();
  const tx = send('tEX1', 1_500, 'tNEW', 100, { pool: 'pq' });
  assert.deepEqual(rules(apply(s, tx)), ['first_move']);
});

test('replaying the same transactions gives byte-identical alerts', () => {
  const run = () => {
    n = 0;
    const s = fresh();
    return [send('tEX1', 0.5, 'tT', 100), send('tEX1', 1_500, 'tT', 120, { fresh: false }), send('tEX2', 9_000, 'tU', 130)]
      .flatMap((t) => apply(s, t));
  };
  const show = (a: Alert[]) => JSON.stringify(a, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  assert.equal(show(run()), show(run()));
});

test('money arriving from outside the cluster raises its balance (so drains are measured against what it really holds)', () => {
  const s = fresh();
  const dep: Tx = { txid: 'dep1', height: 100, seen: 'block', inputs: [{ address: 'tSOMEONE', value: 5_000n * ZEC }], outputs: [{ address: 'tSMALL', pool: 'transparent', value: 5_000n * ZEC, fresh: false }], shieldedOut: 0n };
  assert.deepEqual(apply(s, dep), []);
  assert.equal(s.clusters.get('small')!.balance, 5_020n * ZEC);
  const d = dropped(s, 'dep1'); // a confirmed deposit can't be dropped
  assert.deepEqual(d, []);
});

test('a mempool deposit that is dropped is taken back out', () => {
  const s = fresh();
  apply(s, { txid: 'dep2', height: 100, seen: 'mempool', inputs: [{ address: 'tSOMEONE', value: 100n * ZEC }], outputs: [{ address: 'tSMALL', pool: 'transparent', value: 100n * ZEC, fresh: false }], shieldedOut: 0n });
  assert.equal(s.clusters.get('small')!.balance, 120n * ZEC);
  dropped(s, 'dep2');
  assert.equal(s.clusters.get('small')!.balance, 20n * ZEC);
});

test('an outflow to another watched address is a known address, never "an exchange"', () => {
  const s = fresh();
  const [a] = apply(s, send('tWHALE', 300_000, 'tHOT', 100, { fresh: false }));
  assert.equal(a.rule, 'first_move');
  assert.equal(a.destination, 'known');
});

test('a wallet that already paid 10 new addresses today gets no more probe warnings, but a later drain still cites the probe', () => {
  const s = fresh();
  const sends = Array.from({ length: 11 }, (_, i) => send('tHOT', 0.1, `tCUST${i}`, 100 + i));
  const out = sends.map((t) => rules(apply(s, t)));
  assert.deepEqual(out.slice(0, 10), Array(10).fill(['warning']));
  assert.deepEqual(out[10], []);
  const [a] = apply(s, send('tHOT', 200_000, 'tCUST10', 150, { fresh: false }));
  assert.equal(a.rule, 'first_move');
  assert.equal(a.probeTxid, sends[10].txid);
});

test('the busy count looks back one day only', () => {
  const s = fresh();
  for (let i = 0; i < 10; i++) apply(s, send('tHOT', 0.1, `tC${i}`, 100));
  assert.deepEqual(rules(apply(s, send('tHOT', 0.1, 'tLATE', 100 + DEFAULTS.dailyBlocks))), ['warning']);
});

test('burst: many small sends that add up to less than the floor are not a burst (live 28 Dec: 5 sends, 83 ZEC)', () => {
  const s = fresh();
  const out = [0, 1, 2, 3, 4].flatMap((i) => apply(s, send('tWHALE', 20, `tS${i}`, 100 + i)));
  assert.deepEqual(rules(out), []);
});

test('a busy wallet remembers only its most recent 5,000 payees for look-alike checks', () => {
  const s = fresh();
  for (let i = 0; i < 5_010; i++) apply(s, send('tHOT', 6, `tP${i}`, 100 + i, { fresh: false }));
  const paid = s.clusters.get('hot')!.paid;
  assert.equal(paid.size, 5_000);
  assert.ok(paid.has('tP5009') && !paid.has('tP0'));
});

// A busy wallet: sends ~16,000 ZEC on a usual day, and its usual busiest hour is 3,836 ZEC (the figures of one of the
// live 28 Dec wallets). Busy wallets are judged by the hour: 3x the usual busiest hour, or 10x the usual day.
const busy = (balance: number, o: { median?: number; hour?: number } = {}) => initState(DEFAULTS, [{ address: 'tBUSY', cluster: 'tBUSY' }],
  [{ cluster: 'tBUSY', balance: BigInt(balance) * ZEC, peak30d: BigInt(balance) * ZEC, medianDailyOutflow: BigInt(o.median ?? 16_000) * ZEC,
    dailyOutflowTxs: 200, busiestHour: BigInt(o.hour ?? 3_836) * ZEC }]);

test('a busy wallet paying new addresses less than its usual day is routine (live 28 Dec: 6,590 ZEC from a wallet that sends ~16,000 a day)', () => {
  assert.deepEqual(rules(apply(busy(37_000), send('tBUSY', 6_590, 'tNEW1', 100))), []);
});

test('the same busy wallet moving 17,000 ZEC within an hour (over 3x its busiest hour) is a first move', () => {
  assert.deepEqual(rules(apply(busy(100_000), send('tBUSY', 17_000, 'tNEW2', 100))), ['first_move']);
});

test('a busy wallet: a day above its usual day, but no unusual hour, is routine (half of all days are above the median)', () => {
  const s = busy(100_000);
  // 10 sends of 2,000 to new addresses, 400 blocks apart: 20,000 in the day (more than the usual 16,000), 2,000 an hour.
  const out = Array.from({ length: 10 }, (_, i) => apply(s, send('tBUSY', 2_000, `tD${i}`, 100 + i * 400))).flat();
  assert.deepEqual(rules(out), []);
});

test('a busy wallet: a quarter of its peak in one hour is not enough on its own when that is a normal hour for it', () => {
  // 10,000 is 27% of a 37,000 peak, but under 3x the busiest hour (11,508) and under 10x the usual day.
  assert.deepEqual(rules(apply(busy(37_000), send('tBUSY', 10_000, 'tQ', 100))), []);
});

test('a busy wallet: an hour of 3x its usual busiest hour is a first move, and reports that hour only', () => {
  const s = busy(100_000);
  const early = send('tBUSY', 2_000, 'tE', 100);
  assert.deepEqual(rules(apply(s, early)), []);
  const a = send('tBUSY', 6_000, 'tH1', 1_000), b = send('tBUSY', 6_000, 'tH2', 1_100); // 12,000 within 144 blocks
  assert.deepEqual(rules(apply(s, a)), []);
  const [fm] = apply(s, b);
  assert.equal(fm.rule, 'first_move');
  assert.deepEqual(fm.txids, [a.txid, b.txid]); // not the routine send 900 blocks earlier
  assert.equal(fm.amountZat, 12_000n * ZEC);
});

test('a busy wallet: ten times its usual day within 24 hours is a first move even when no single hour stands out', () => {
  const s = busy(100_000, { median: 500, hour: 2_000 }); // the hour rule needs 6,000 in an hour
  const txs = Array.from({ length: 5 }, (_, i) => send('tBUSY', 1_000, `tT${i}`, 100 + i * 200));
  const out = txs.map((t) => apply(s, t));
  assert.deepEqual(out.slice(0, 4).flat(), []);
  assert.equal(out[4][0].rule, 'first_move');
  assert.equal(out[4][0].amountZat, 5_000n * ZEC); // 10 x 500
  assert.deepEqual(out[4][0].txids, txs.map((t) => t.txid));
});

test('a busy wallet holding less than 3x its busiest hour: an hour that empties it is a first move', () => {
  // A hot wallet that sends 22,738 ZEC on a usual day with a 11,080 ZEC busiest hour, holding 9,156: emptied in two sends.
  const s = busy(9_156, { median: 22_738, hour: 11_080 });
  const a = send('tBUSY', 4_578, 'tX1', 100), b = send('tBUSY', 4_578, 'tX2', 120);
  assert.deepEqual(rules(apply(s, a)), []); // half of it: a normal hour
  const out = apply(s, b);
  assert.equal(out[0].rule, 'first_move');
  assert.deepEqual(out[0].txids, [a.txid, b.txid]);
  assert.equal(out[0].amountZat, 9_156n * ZEC);
});

test('a busy wallet sending most of what it holds, but keeping more than a tenth, is judged by its busiest hour', () => {
  assert.deepEqual(rules(apply(busy(9_156, { median: 22_738, hour: 11_080 }), send('tBUSY', 8_000, 'tX3', 100))), []); // 1,156 left
});

test('a busy wallet with a small busiest hour still needs the 1,000 ZEC floor', () => {
  assert.deepEqual(rules(apply(busy(100_000, { median: 50, hour: 100 }), send('tBUSY', 900, 'tF', 100))), []);
});

test('wallets joined by a shared spend add their busiest hours', () => {
  const unit = (c: string) => ({ cluster: c, balance: 50_000n * ZEC, peak30d: 50_000n * ZEC, medianDailyOutflow: 1_000n * ZEC, dailyOutflowTxs: 20, busiestHour: 2_000n * ZEC });
  const s = initState(DEFAULTS, [{ address: 'tJA', cluster: 'tJA' }, { address: 'tJB', cluster: 'tJB' }], [unit('tJA'), unit('tJB')]);
  // 7,000 together: over 3x one unit's busiest hour (6,000), under 3x the joined wallet's (12,000), under 10x its day (20,000).
  const tx: Tx = { txid: 'tJOIN', height: 100, seen: 'block', inputs: [{ address: 'tJA', value: 3_500n * ZEC }, { address: 'tJB', value: 3_500n * ZEC }],
    outputs: [{ address: 'tJX', pool: 'transparent', value: 7_000n * ZEC, fresh: true }], shieldedOut: 0n };
  assert.deepEqual(rules(apply(s, tx)), []);
});

test('a quiet wallet (no usual outflow) sending 1,000 ZEC to a new address is still a first move', () => {
  const s = initState(DEFAULTS, [{ address: 'tQUIET', cluster: 'tQUIET' }],
    [{ cluster: 'tQUIET', balance: 50_000n * ZEC, peak30d: 50_000n * ZEC, medianDailyOutflow: 0n, dailyOutflowTxs: 0 }]);
  assert.deepEqual(rules(apply(s, send('tQUIET', 1_000, 'tNEW3', 100))), ['first_move']);
});
