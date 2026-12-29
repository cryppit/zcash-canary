import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baseline } from '../src/baseline.ts';
import { DEFAULTS, ZEC } from '../src/engine.ts';

const DAY = DEFAULTS.dailyBlocks; // 3456 blocks of 25 s
const TIP = 4_000_000;
const z = (n: number) => BigInt(n) * ZEC;

test('an address with no moves in 30 days: the peak is what it holds, no usual outflow', () => {
  assert.deepEqual(baseline([], z(50_000), TIP), { peak30d: z(50_000), medianDailyOutflow: 0n, dailyOutflowTxs: 0, busiestHour: 0n });
});

test('a busy wallet: the peak is the highest balance in the window, walked back from today', () => {
  // Today 1,000. Yesterday it sent 2,000 (so held 3,000 before); before that it received 2,000.
  const txs = [{ height: TIP - DAY + 10, change: -z(2_000) }, { height: TIP - DAY - 10, change: z(2_000) }];
  assert.equal(baseline(txs, z(1_000), TIP).peak30d, z(3_000));
});

test('usual daily outflow is the median over all 30 days, quiet days counting as zero', () => {
  const every = Array.from({ length: 30 }, (_, d) => ({ height: TIP - d * DAY - 5, change: -z(1_000 + d) }));
  assert.equal(baseline(every, z(100_000), TIP).medianDailyOutflow, z(1_014) + z(1) / 2n); // median of 1,000..1,029
  assert.equal(baseline(every, z(100_000), TIP).dailyOutflowTxs, 1);
  const tenDays = every.slice(0, 10);
  assert.equal(baseline(tenDays, z(100_000), TIP).medianDailyOutflow, 0n);
});

test('small sends (under the 5 ZEC probe size) are left out, as the engine leaves them out', () => {
  const txs = Array.from({ length: 30 }, (_, d) => ({ height: TIP - d * DAY - 5, change: -z(4) }));
  const b = baseline(txs, z(10_000), TIP);
  assert.equal(b.medianDailyOutflow, 0n);
  assert.equal(b.dailyOutflowTxs, 0);
});

test('daily send counts use the median day', () => {
  const txs = Array.from({ length: 30 }, (_, d) => Array.from({ length: d < 20 ? 40 : 2 }, (_, k) => ({ height: TIP - d * DAY - 5 - k, change: -z(10) }))).flat();
  assert.equal(baseline(txs, z(1_000_000), TIP).dailyOutflowTxs, 40);
});

test('the usual busiest hour: the median over 30 days of each day\'s largest 1-hour outflow, quiet days counting as zero', () => {
  const HOUR = DEFAULTS.hourBlocks;
  // Every day: 1,000 and 500 sent 50 blocks apart (one hour holds both), then 700 much later in the day.
  const close = Array.from({ length: 30 }, (_, d) => [{ height: TIP - d * DAY - 5, change: -z(1_000) },
    { height: TIP - d * DAY - 55, change: -z(500) }, { height: TIP - d * DAY - 2_000, change: -z(700) }]).flat();
  assert.equal(baseline(close, z(100_000), TIP).busiestHour, z(1_500));
  // The same sends an hour or more apart: the busiest hour is the largest single send.
  const apart = close.map((x, i) => (i % 3 === 1 ? { ...x, height: x.height - HOUR } : x));
  assert.equal(baseline(apart, z(100_000), TIP).busiestHour, z(1_000));
  // Active on only 10 of 30 days: the usual busiest hour is 0, like the usual day.
  assert.equal(baseline(close.slice(0, 30), z(100_000), TIP).busiestHour, 0n);
  // Sends under the probe size are left out.
  assert.equal(baseline(close.map((x) => ({ ...x, change: -z(4) })), z(100_000), TIP).busiestHour, 0n);
});

test('a busiest hour never spans two days, as each day is measured on its own', () => {
  // Every day, 800 sent 10 blocks before the day boundary and 800 sent 10 blocks after it: never more than 800 in a day's hour.
  const txs = Array.from({ length: 29 }, (_, d) => [{ height: TIP - (d + 1) * DAY + 10, change: -z(800) }, { height: TIP - (d + 1) * DAY - 9, change: -z(800) }]).flat();
  assert.equal(baseline(txs, z(100_000), TIP).busiestHour, z(800));
});

test('moves outside the window, unmined, or above the tip are ignored', () => {
  const txs = [{ height: TIP - 30 * DAY - 1, change: -z(90_000) }, { height: 0, change: -z(90_000) }, { height: -1, change: -z(90_000) }, { height: TIP + 1, change: -z(90_000) }];
  assert.deepEqual(baseline(txs, z(5_000), TIP), { peak30d: z(5_000), medianDailyOutflow: 0n, dailyOutflowTxs: 0, busiestHour: 0n });
});

test('the peak is never below what the address holds now', () => {
  const txs = [{ height: TIP - 5, change: z(9_000) }]; // just received: held 1,000 before
  assert.equal(baseline(txs, z(10_000), TIP).peak30d, z(10_000));
});

import { applyBaselines } from '../src/baseline.ts';

test('baselines raise the seeds, never lower the peak below the balance, and are refused when stale', () => {
  const seeds = [{ cluster: 'tA', balance: z(10_000), peak30d: z(10_000), medianDailyOutflow: 0n, dailyOutflowTxs: 0 },
    { cluster: 'tB', balance: z(500), peak30d: z(500), medianDailyOutflow: 0n, dailyOutflowTxs: 0 }];
  const file = { tip: TIP, addresses: { tA: { peak30d: '800000000000', medianDailyOutflow: '200000000000', dailyOutflowTxs: 30, busiestHour: '50000000000', complete: true },
    tB: { peak30d: '9000000000000', medianDailyOutflow: '0', dailyOutflowTxs: 0, busiestHour: '0', complete: false } } };
  const r = applyBaselines(seeds, file, TIP + 100);
  assert.equal(r.applied, 1);
  assert.deepEqual(r.seeds[0], { cluster: 'tA', balance: z(10_000), peak30d: z(10_000), medianDailyOutflow: z(2_000), dailyOutflowTxs: 30, busiestHour: z(500) }); // peak kept at the balance
  assert.deepEqual(r.seeds[1], seeds[1]); // an incomplete history is not used
  const stale = applyBaselines(seeds, file, TIP + DAY + 1);
  assert.equal(stale.applied, 0);
  assert.match(stale.note, /older than a day/);
  assert.equal(applyBaselines(seeds, null, TIP).applied, 0);
});

test('a baselines file from before the busiest hour was recorded is not used (its busy wallets would alert on every 1,000 ZEC hour)', () => {
  const seeds = [{ cluster: 'tA', balance: z(10_000), peak30d: z(10_000), medianDailyOutflow: 0n, dailyOutflowTxs: 0 }];
  const old = { tip: TIP, addresses: { tA: { peak30d: '800000000000', medianDailyOutflow: '200000000000', dailyOutflowTxs: 30, complete: true } } };
  const r = applyBaselines(seeds, old as unknown as Parameters<typeof applyBaselines>[1], TIP + 100);
  assert.equal(r.applied, 0);
  assert.deepEqual(r.seeds[0], seeds[0]);
  assert.match(r.note, /busiest hour/);
});
