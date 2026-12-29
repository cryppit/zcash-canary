// Each watched address's normal behaviour over the last 30 days, so a busy wallet's routine sends don't look unusual on
// day one (forum t/60424 post 19: the baseline for an address picked up mid-flight). Pure: the caller supplies the
// address's per-transaction balance changes (read from an indexer, cross-checked against the chain) and today's balance.
// Matches the engine: change back to the address nets out (a balance change is already net), and sends under the probe
// size are left out of the outflow figures, as the engine leaves them out of its window.
import { DEFAULTS, type Zat } from './engine.ts';

export interface BalanceChange { height: number; change: Zat }
export interface Baseline { peak30d: Zat; medianDailyOutflow: Zat; dailyOutflowTxs: number; busiestHour: Zat }

const medianBig = (v: Zat[]) => {
  const s = [...v].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const m = s.length >> 1;
  return s.length === 0 ? 0n : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2n;
};
const medianNum = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length === 0 ? 0 : s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

export function baseline(changes: BalanceChange[], balanceNow: Zat, tip: number,
  c: { days: number; dailyBlocks: number; probeMax: Zat; hourBlocks: number } = { days: 30, dailyBlocks: DEFAULTS.dailyBlocks, probeMax: DEFAULTS.probeMax, hourBlocks: DEFAULTS.hourBlocks }): Baseline {
  const span = c.days * c.dailyBlocks;
  const inWindow = changes.filter((x) => x.height > 0 && x.height <= tip && tip - x.height < span).sort((a, b) => b.height - a.height);
  let held = balanceNow, peak = balanceNow;
  const out = Array.from({ length: c.days }, () => 0n), count = Array.from({ length: c.days }, () => 0);
  const sends = Array.from({ length: c.days }, () => [] as Array<{ height: number; sent: Zat }>);
  for (const x of inWindow) {
    held -= x.change; // walking back: before this transaction the address held this much
    if (held > peak) peak = held;
    const sent = -x.change;
    if (sent >= c.probeMax) { const d = Math.floor((tip - x.height) / c.dailyBlocks); out[d] += sent; count[d]++; sends[d].push({ height: x.height, sent }); }
  }
  // Each day's busiest hour: the most sent within any hour ending at one of that day's sends (an hour never spans two days).
  const busiest = sends.map((day) => day.reduce((best, e) => {
    const h = day.filter((x) => x.height <= e.height && e.height - x.height < c.hourBlocks).reduce((t, x) => t + x.sent, 0n);
    return h > best ? h : best;
  }, 0n));
  return { peak30d: peak, medianDailyOutflow: medianBig(out), dailyOutflowTxs: medianNum(count), busiestHour: medianBig(busiest) };
}

export interface BaselineFile { tip: number; addresses: Record<string, { peak30d: string; medianDailyOutflow: string; dailyOutflowTxs: number; busiestHour: string; complete: boolean }> }
interface Seed { cluster: string; balance: Zat; peak30d: Zat; medianDailyOutflow: Zat; dailyOutflowTxs: number; busiestHour?: Zat }

/** Folds a baselines file (tools/baselines.ts) into fresh seeds. A file read more than a day before the seed height, or
 *  an address whose history could not be read in full, leaves today's behaviour (peak = balance, no usual outflow). */
export function applyBaselines<S extends Seed>(seeds: S[], file: BaselineFile | null, seedTip: number, maxAgeBlocks = DEFAULTS.dailyBlocks): { seeds: S[]; applied: number; note: string } {
  if (!file) return { seeds, applied: 0, note: 'no baselines file: peaks start at today\'s balances' };
  if (seedTip - file.tip > maxAgeBlocks) return { seeds, applied: 0, note: `baselines are older than a day (height ${file.tip}): not used` };
  // Written before the busiest hour was recorded: its busy wallets would be judged against a 0 hour, so rebuild instead.
  if (Object.values(file.addresses).some((b) => b.complete && b.busiestHour === undefined)) {
    return { seeds, applied: 0, note: 'baselines file has no busiest hour (written by an older version): not used; run tools/baselines.ts again' };
  }
  let applied = 0;
  const out = seeds.map((s) => {
    const b = file.addresses[s.cluster];
    if (!b?.complete) return s;
    applied++;
    const peak = BigInt(b.peak30d);
    return { ...s, peak30d: peak > s.balance ? peak : s.balance, medianDailyOutflow: BigInt(b.medianDailyOutflow), dailyOutflowTxs: b.dailyOutflowTxs,
      busiestHour: BigInt(b.busiestHour) };
  });
  return { seeds: out, applied, note: `baselines from height ${file.tip} applied to ${applied} of ${seeds.length} addresses` };
}
