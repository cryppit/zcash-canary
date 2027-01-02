// The rules engine of the Zcash first-move watcher. Pure and deterministic: no clock, no network, no randomness.
// The ingest feeds it transactions (with spent outputs resolved and "fresh" decided); it returns alerts with receipts.
// Design and evidence: reports/Zcash whale outflow alerts.md (incidents with band escalation instead of a cooldown;
// probes never arm anything; change back to the same cluster is netted out). Addresses only: one floor for every
// address, no owner names or exchange flags (forum t/60424 post 17); live, each address is its own cluster.
// Several watched units spending together in one transaction are one wallet from then on (common-input ownership, read
// from the chain, never from a label; forum t/60424 post 19), so change back to any of them nets out. An address we
// don't watch that spends alongside a watched one joins that wallet the same way (t/60424 posts 21 and 23).
import { createHash } from 'node:crypto';

export type Zat = bigint;
export const ZEC = 100_000_000n;
export type Pool = 'transparent' | 'pq' | 'sapling' | 'orchard' | 'ironwood';
/** `credit`: a coin the wallet's balance did not include yet (resolved from its previous transaction, not the coin index). */
export interface TxIn { address: string; value: Zat; credit?: boolean }
/** `counted`: already in its wallet's balance (the watcher pulled it, or read it from this transaction before). */
export interface TxOut { address: string | null; pool: Pool; value: Zat; fresh: boolean; counted?: boolean }
/** `height` is the block height, or the next height for a mempool sighting. `shieldedOut`: value leaving shielded pools. */
export interface Tx { txid: string; height: number; seen: 'mempool' | 'block'; inputs: TxIn[]; outputs: TxOut[]; shieldedOut: Zat }
export interface Watch { address: string; cluster: string }
/** `busiestHour`: the usual busiest hour's outflow (tools/baselines.ts); 0 when unknown. */
export interface ClusterSeed { cluster: string; balance: Zat; peak30d: Zat; medianDailyOutflow: Zat; dailyOutflowTxs: number; busiestHour?: Zat }

export interface Config {
  floor: Zat; deshieldFloor: Zat; busySends: number;
  zatBands: Zat[]; pctBands: number[];
  incidentBlocks: number; probeMax: Zat; probeLinkBlocks: number; dustMax: Zat;
  drainPct: number; drainBlocks: number; burstWindow: number; burstFactor: number; burstMin: number; dailyBlocks: number;
  hourBlocks: number; busyHourFactor: number; busyDayFactor: number;
}
// 25 s blocks: 144 = 1 hour, 36 = 15 minutes, 3456 = 24 hours.
export const DEFAULTS: Config = {
  // Powers of ten for everyone, starting at 1,000 ZEC. busySends: a wallet that already paid this many new addresses in
  // the last day (an exchange paying customers, whoever owns it) gets no more probe warnings.
  floor: 1_000n * ZEC, deshieldFloor: 1_000n * ZEC, busySends: 10,
  zatBands: [1_000n * ZEC, 10_000n * ZEC, 100_000n * ZEC], pctBands: [25, 50, 90],
  incidentBlocks: 3456, probeMax: 5n * ZEC, probeLinkBlocks: 3456, dustMax: ZEC / 100n,
  drainPct: 90, drainBlocks: 144, burstWindow: 36, burstFactor: 10, burstMin: 5, dailyBlocks: 3456,
  // A wallet that sends on most days is judged by the hour: 3x its usual busiest hour or an hour that empties it, or 10x
  // its usual day (30 days of the 12 busiest watched wallets replayed: 33 routine first moves instead of 153, and a send
  // of the whole balance at 200 random moments per wallet alerted every time).
  hourBlocks: 144, busyHourFactor: 3, busyDayFactor: 10,
};

export type Rule = 'first_move' | 'escalation' | 'drain' | 'burst' | 'warning' | 'deshield' | 'status' | 'whale_drain';
export type Destination = 'probed' | 'shielded' | 'fresh' | 'known';
export interface Alert {
  id: string; rule: Rule; cluster: string; height: number; status: 'mempool' | 'confirmed' | 'dropped';
  sources: string[]; txids: string[]; amountZat: Zat; cumulativeZat?: Zat; fractionOfPeak?: number;
  destination?: Destination; band?: string; incident?: string; probeTxid?: string; refersTo?: string;
  reason?: 'probe' | 'lookalike'; mimics?: string; receipt: string;
  // whale_drain only (src/whale.ts): the shape from the address's history, why rule 4 passed, the dominant output's share
  // of the balance before in basis points (rounded down), and whether the history was read within the cap.
  // balanceFrom: the balance those shares are of ('history': the address's own history; 'coins': the watcher's count).
  shape?: 'theft' | 'bunker'; whaleReason?: 'max_transfer' | 'whitehat_split'; shareBp?: number; history?: 'checked' | 'unchecked';
  balanceFrom?: 'history' | 'coins';
}

interface Incident { id: string; opened: number; cumulative: Zat; zatBand: number; pctBand: number; txids: string[]; drained: boolean }
interface ClusterState {
  balance: Zat; peak30d: Zat; medianDailyOutflow: Zat; dailyOutflowTxs: number; busiestHour: Zat;
  freshSends: number[]; // heights of small sends to new addresses in the last day
  window: Array<{ txid: string; height: number; net: Zat; dest: Destination; sources: string[] }>;
  incident?: Incident; history: Array<{ height: number; balance: Zat }>;
  probes: Array<{ dest: string; height: number; txid: string }>; paid: Set<string>;
  outflowHeights: number[]; lastBurst?: number;
}
interface Seen { status: 'mempool' | 'confirmed' | 'dropped'; alerts: string[]; effects: Array<{ cluster: string; net: Zat; inflow?: boolean }> }
export interface State {
  config: Config; configHash: string; watch: Map<string, Watch>; clusters: Map<string, ClusterState>;
  seen: Map<string, Seen>;
  alias: Map<string, string>; // a unit joined into another by a shared spend -> the unit it joined
  joined: Map<string, string>; // an address not on the watch list that spent with a watched one -> the unit it joined
}

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x instanceof Set ? [...x] : x));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
/** The receipt hash every alert carries: sha256 of the same JSON form (bigints as strings, Sets as arrays). */
export const receiptOf = (v: unknown): string => sha(json(v));

export function initState(config: Config, watches: Watch[], seeds: ClusterSeed[]): State {
  const watch = new Map(watches.map((w) => [w.address, w]));
  const clusters = new Map<string, ClusterState>();
  for (const s of seeds) {
    clusters.set(s.cluster, { balance: s.balance, peak30d: s.peak30d, medianDailyOutflow: s.medianDailyOutflow, dailyOutflowTxs: s.dailyOutflowTxs,
      busiestHour: s.busiestHour ?? 0n, freshSends: [], window: [], history: [], probes: [], paid: new Set(), outflowHeights: [] });
  }
  return { config, configHash: sha(json(config)), watch, clusters, seen: new Map(), alias: new Map(), joined: new Map() };
}

const fraction = (part: Zat, whole: Zat) => (whole > 0n ? Number((part * 10_000n) / whole) / 10_000 : 0);
const bandIndex = (cum: Zat, c: Config) => c.zatBands.filter((b) => cum >= b).length;
const pctIndex = (cum: Zat, peak: Zat, c: Config) => (peak > 0n ? c.pctBands.filter((p) => cum * 100n >= BigInt(p) * peak).length : 0);
const zecLabel = (z: Zat) => `${z / ZEC} ZEC`;
const root = (s: State, unit: string) => { let k = unit; while (s.alias.has(k)) k = s.alias.get(k)!; return k; };
export const unitOf = (s: State, address: string | null): string | undefined => {
  if (!address) return undefined;
  const u = s.watch.get(address)?.cluster ?? s.joined.get(address);
  return u === undefined ? undefined : root(s, u);
};
/** On the watch list, or joined to a watched wallet by a shared spend. */
export const isWatched = (s: State, address: string | null): boolean => unitOf(s, address) !== undefined;

/** Coins of a watched or joined address that its wallet's balance did not include (pulled after a join): adds them to
 * the balance and to the peak (the wallet held them all along). Does nothing for an address nobody watches. */
export function credit(s: State, address: string, zat: Zat): void {
  const u = unitOf(s, address); const cs = u === undefined ? undefined : s.clusters.get(u);
  if (!cs || zat <= 0n) return;
  cs.balance += zat; cs.peak30d += zat;
}

/** Joins unit `from` into `into`: balances, baselines, open incident and recent history become the wallet's. */
function join(s: State, into: string, from: string, height: number) {
  s.alias.set(from, into);
  const a = s.clusters.get(into), b = s.clusters.get(from);
  s.clusters.delete(from);
  if (!b) return;
  if (!a) { s.clusters.set(into, b); return; }
  const byHeight = <T extends { height: number }>(x: T[]) => x.sort((p, q) => p.height - q.height);
  a.balance += b.balance; a.peak30d += b.peak30d; // the sum of the peaks: an upper bound on the wallet's peak
  a.medianDailyOutflow += b.medianDailyOutflow; a.dailyOutflowTxs += b.dailyOutflowTxs; a.busiestHour += b.busiestHour;
  a.freshSends = [...a.freshSends, ...b.freshSends].sort((p, q) => p - q);
  a.window = byHeight([...a.window, ...b.window]);
  a.history = [{ height, balance: a.balance }]; // drains are measured from the join on, against the joined balance
  a.probes = byHeight([...a.probes, ...b.probes]);
  for (const x of b.paid) a.paid.add(x);
  a.outflowHeights = [...a.outflowHeights, ...b.outflowHeights].sort((p, q) => p - q);
  if (b.lastBurst !== undefined && (a.lastBurst === undefined || b.lastBurst > a.lastBurst)) a.lastBurst = b.lastBurst;
  const [i, j] = [a.incident, b.incident].filter((x): x is Incident => !!x).sort((p, q) => p.opened - q.opened || p.id.localeCompare(q.id));
  if (i && j) {
    i.cumulative += j.cumulative; i.txids = [...i.txids, ...j.txids]; i.drained ||= j.drained;
    i.zatBand = Math.max(i.zatBand, j.zatBand); i.pctBand = Math.max(i.pctBand, j.pctBand);
  }
  a.incident = i;
}

/** Look-alike checks compare against this many of a wallet's most recent payees (exchanges pay thousands a day). */
export const PAID_MAX = 5_000;

/** Drops a long-settled transaction from memory (the watcher calls it two days after it confirmed). */
export function forget(s: State, txid: string): void { s.seen.delete(txid); }

/** Applies one sighting of a transaction; mutates `s` and returns the alerts it causes, in a fixed order. */
export function apply(s: State, tx: Tx): Alert[] {
  const c = s.config;
  const status = tx.seen === 'block' ? 'confirmed' : 'mempool';
  const prev = s.seen.get(tx.txid);
  if (prev) {
    if (tx.seen === 'block' && prev.status === 'mempool') {
      prev.status = 'confirmed';
      return prev.alerts.map((id) => statusAlert(s, tx.txid, tx.height, 'confirmed', id));
    }
    return [];
  }
  const out: Alert[] = [];
  const rec: Seen = { status, alerts: [], effects: [] };
  s.seen.set(tx.txid, rec);
  const emit = (a: Omit<Alert, 'receipt' | 'status' | 'height'>) => {
    const full = { ...a, status, height: tx.height } as Alert;
    full.receipt = sha(json({ rule: a.rule, cluster: a.cluster, txids: a.txids, amountZat: a.amountZat, band: a.band, config: s.configHash }));
    out.push(full); rec.alerts.push(full.id);
    return full;
  };

  // Watched units spending together are one wallet: join them (into the first by name) before netting. Any other address
  // spending in the same transaction joins that wallet too, and coins its balance did not include are added first.
  const spenders = [...new Set(tx.inputs.map((i) => unitOf(s, i.address)).filter((u): u is string => !!u))].sort();
  for (const u of spenders.slice(1)) join(s, spenders[0], u, tx.height);
  if (spenders.length) {
    for (const i of tx.inputs) if (!isWatched(s, i.address)) s.joined.set(i.address, spenders[0]);
    for (const i of tx.inputs) if (i.credit) credit(s, i.address, i.value);
  }

  // Net outflow per watched cluster: what its addresses spent minus what came back to them (change, consolidation).
  const spent = new Map<string, { zat: Zat; sources: Set<string> }>();
  for (const i of tx.inputs) {
    const u = unitOf(s, i.address); if (!u) continue;
    const e = spent.get(u) ?? { zat: 0n, sources: new Set<string>() };
    e.zat += i.value; e.sources.add(i.address); spent.set(u, e);
  }
  for (const [cluster, sp] of [...spent].sort(([a], [b]) => a.localeCompare(b))) {
    const cs = s.clusters.get(cluster); if (!cs) continue;
    const back = tx.outputs.filter((o) => unitOf(s, o.address) === cluster).reduce((t, o) => t + o.value, 0n);
    const net = sp.zat - back;
    if (net <= 0n) continue;
    const others = tx.outputs.filter((o) => unitOf(s, o.address) !== cluster);
    const sources = [...sp.sources].sort();
    for (const o of others) if (o.address) { cs.paid.delete(o.address); cs.paid.add(o.address); } // most recent last
    for (const a of cs.paid) { if (cs.paid.size <= PAID_MAX) break; cs.paid.delete(a); } // a busy wallet keeps its latest payees only
    cs.probes = cs.probes.filter((p) => tx.height - p.height <= c.probeLinkBlocks);
    const probe = cs.probes.find((p) => others.some((o) => o.address === p.dest));
    const dest: Destination = probe ? 'probed'
      : others.some((o) => o.pool !== 'transparent' && o.pool !== 'pq') ? 'shielded'
      : others.some((o) => o.fresh) ? 'fresh' : 'known';

    // A probe: a small send to a fresh address goes on the warning list and arms nothing.
    if (net < c.probeMax) {
      const freshOut = others.filter((o) => o.fresh && o.address);
      if (freshOut.length) {
        for (const o of freshOut) cs.probes.push({ dest: o.address!, height: tx.height, txid: tx.txid });
        // Busy wallets pay small amounts to new addresses all day (seen live 28 Dec on two exchange hot wallets): remember the
        // send for a later drain, but list it as a warning only while the wallet is quiet. Decided by behaviour, not labels.
        cs.freshSends = cs.freshSends.filter((h) => tx.height - h < c.dailyBlocks);
        const busy = cs.freshSends.length >= c.busySends;
        cs.freshSends.push(tx.height);
        if (!busy) emit({ id: `${tx.txid}:warning:${cluster}`, rule: 'warning', reason: 'probe', cluster, sources, txids: [tx.txid], amountZat: net, destination: 'fresh' });
      }
      continue;
    }

    rec.effects.push({ cluster, net });
    cs.history.push({ height: tx.height, balance: cs.balance });
    cs.balance -= net;
    cs.history.push({ height: tx.height, balance: cs.balance });
    cs.history = cs.history.filter((h) => tx.height - h.height <= c.drainBlocks);
    cs.window.push({ txid: tx.txid, height: tx.height, net, dest, sources });
    cs.window = cs.window.filter((w) => tx.height - w.height < c.incidentBlocks);
    cs.outflowHeights.push(tx.height);
    cs.outflowHeights = cs.outflowHeights.filter((h) => tx.height - h < c.burstWindow);
    if (cs.incident && tx.height - cs.incident.opened >= c.incidentBlocks) cs.incident = undefined;

    const floor = c.floor;
    const inc = cs.incident;
    if (inc) {
      inc.cumulative += net; inc.txids.push(tx.txid);
      const zb = bandIndex(inc.cumulative, c), pb = pctIndex(inc.cumulative, cs.peak30d, c);
      if (zb > inc.zatBand || pb > inc.pctBand) {
        const band = pb > inc.pctBand ? `${c.pctBands[pb - 1]}%` : zecLabel(c.zatBands[zb - 1]);
        inc.zatBand = Math.max(zb, inc.zatBand); inc.pctBand = Math.max(pb, inc.pctBand);
        emit({ id: `${tx.txid}:escalation:${cluster}`, rule: 'escalation', cluster, sources, txids: [tx.txid], amountZat: net, cumulativeZat: inc.cumulative,
          fractionOfPeak: fraction(inc.cumulative, cs.peak30d), destination: dest, band, incident: inc.id, ...(probe ? { probeTxid: probe.txid } : {}) });
      }
    } else {
      const sum = cs.window.reduce((t, w) => t + w.net, 0n);
      // The sends that make the move: the whole day for a quiet wallet; for a busy one, the last hour unless the day is
      // what stands out (so a theft isn't reported with a day of routine withdrawals mixed in).
      let move = cs.window, total = sum, meaningful: boolean;
      if (cs.medianDailyOutflow > 0n) {
        // A wallet that sends on most days: half of its days are above its usual day, and an exchange pays new addresses
        // all day, so a quarter of the peak or a new address says nothing. An hour far above its usual busiest hour does, and
        // so does an hour that empties it (drainPct of what it held before the hour): a hot wallet holding less than its
        // busiest hour is topped up, not emptied.
        const hour = cs.window.filter((w) => tx.height - w.height < c.hourBlocks);
        const hourSum = hour.reduce((t, w) => t + w.net, 0n);
        const need = BigInt(c.busyHourFactor) * cs.busiestHour;
        const emptied = hourSum >= floor && cs.balance * 100n <= BigInt(100 - c.drainPct) * (cs.balance + hourSum);
        const byHour = emptied || hourSum >= (need > floor ? need : floor);
        meaningful = byHour || sum >= BigInt(c.busyDayFactor) * cs.medianDailyOutflow;
        if (byHour) { move = hour; total = hourSum; }
      } else {
        // A quiet wallet (no usual outflow): a quarter of its peak, or any move to a new address, the shielded pool or a
        // tested address.
        meaningful = sum * 100n >= 25n * cs.peak30d
          || cs.window.some((w) => w.dest !== 'known');
      }
      if (total >= floor && meaningful) {
        const zb = bandIndex(total, c), pb = pctIndex(total, cs.peak30d, c);
        const id = `${tx.txid}:first_move:${cluster}`;
        cs.incident = { id, opened: tx.height, cumulative: total, zatBand: zb, pctBand: pb, txids: move.map((w) => w.txid), drained: false };
        const band = pb > 0 ? `${c.pctBands[pb - 1]}%` : zb > 0 ? zecLabel(c.zatBands[zb - 1]) : undefined;
        emit({ id, rule: 'first_move', cluster, sources: [...new Set(move.flatMap((w) => w.sources))].sort(), txids: move.map((w) => w.txid),
          amountZat: total, cumulativeZat: total, fractionOfPeak: fraction(total, cs.peak30d), destination: dest, ...(band ? { band } : {}), incident: id,
          ...(probe ? { probeTxid: probe.txid } : {}) });
      }
    }

    // Drain: the cluster fell (drainPct)% toward zero within drainBlocks, by at least the floor.
    const open = cs.incident;
    if (open && !open.drained) {
      const max = cs.history.reduce((m, h) => (h.balance > m ? h.balance : m), 0n);
      if (max > 0n && cs.balance * 100n <= BigInt(100 - c.drainPct) * max && max - cs.balance >= floor) {
        open.drained = true;
        emit({ id: `${tx.txid}:drain:${cluster}`, rule: 'drain', cluster, sources, txids: [tx.txid], amountZat: max - cs.balance,
          fractionOfPeak: fraction(max - cs.balance, cs.peak30d), incident: open.id });
      }
    }
    // Burst: many outflows in burstWindow against the cluster's normal daily count.
    // ...and only when those sends add up to the floor: five small withdrawals are routine, not news (live 28 Dec).
    const need = Math.max(c.burstMin, Math.ceil((c.burstFactor * cs.dailyOutflowTxs * c.burstWindow) / c.dailyBlocks));
    const w = cs.window.slice(-cs.outflowHeights.length);
    if (cs.outflowHeights.length >= need && w.reduce((t, x) => t + x.net, 0n) >= floor
      && (cs.lastBurst === undefined || tx.height - cs.lastBurst >= c.burstWindow)) {
      cs.lastBurst = tx.height;
      emit({ id: `${tx.txid}:burst:${cluster}`, rule: 'burst', cluster, sources, txids: w.map((x) => x.txid), amountZat: w.reduce((t, x) => t + x.net, 0n),
        ...(cs.incident ? { incident: cs.incident.id } : {}) });
    }
  }

  // Money arriving from outside a cluster raises its balance (and its peak), so drains are measured against what it holds.
  const received = new Map<string, Zat>();
  for (const o of tx.outputs) {
    const u = unitOf(s, o.address);
    if (!u || spent.has(u) || o.counted) continue;
    received.set(u, (received.get(u) ?? 0n) + o.value);
  }
  for (const [cluster, zat] of [...received].sort(([a], [b]) => a.localeCompare(b))) {
    const cs = s.clusters.get(cluster); if (!cs) continue;
    cs.balance += zat;
    if (cs.balance > cs.peak30d) cs.peak30d = cs.balance;
    rec.effects.push({ cluster, net: -zat, inflow: true });
  }

  // Deshield: a large exit from the shielded pools landing on fresh transparent addresses.
  if (tx.shieldedOut >= c.deshieldFloor) {
    const land = tx.outputs.filter((o) => o.fresh && o.address && (o.pool === 'transparent' || o.pool === 'pq') && !isWatched(s, o.address));
    const zat = land.reduce((t, o) => t + o.value, 0n);
    if (zat >= c.deshieldFloor) {
      emit({ id: `${tx.txid}:deshield`, rule: 'deshield', cluster: 'shielded-pools', sources: [], txids: [tx.txid], amountZat: zat, destination: 'fresh' });
    }
  }
  // Look-alike dust: a tiny deposit into a watched cluster from an address mimicking one the cluster paid before.
  if (tx.inputs.length && tx.inputs.every((i) => !isWatched(s, i.address))) {
    const sender = tx.inputs[0].address;
    for (const o of tx.outputs) {
      const u = unitOf(s, o.address);
      if (!u || o.value > c.dustMax) continue;
      const cs = s.clusters.get(u);
      const mimic = cs && [...cs.paid].sort().find((p) => p !== sender && p.slice(0, 6) === sender.slice(0, 6) && p.slice(-4) === sender.slice(-4));
      if (mimic) emit({ id: `${tx.txid}:warning:lookalike:${u}`, rule: 'warning', reason: 'lookalike', mimics: mimic, cluster: u,
        sources: [sender], txids: [tx.txid], amountZat: o.value });
    }
  }
  return out;
}

function statusAlert(s: State, txid: string, height: number, status: 'confirmed' | 'dropped', refersTo: string): Alert {
  const a: Alert = { id: `${refersTo}:${status}`, rule: 'status', cluster: refersTo.split(':').at(-1) ?? '', height, status, sources: [], txids: [txid], amountZat: 0n, refersTo, receipt: '' };
  a.receipt = sha(json({ rule: 'status', status, refersTo, config: s.configHash }));
  return a;
}

/** A mempool transaction expired unmined: report it dropped and undo its outflow everywhere. */
export function dropped(s: State, txid: string): Alert[] {
  const rec = s.seen.get(txid);
  if (!rec || rec.status !== 'mempool') return [];
  rec.status = 'dropped';
  for (const e of rec.effects) {
    const cs = s.clusters.get(root(s, e.cluster)); if (!cs) continue; // a join stays: the shared spend was still signed
    cs.balance += e.net;
    if (e.inflow) continue;
    cs.window = cs.window.filter((w) => w.txid !== txid);
    cs.outflowHeights = cs.outflowHeights.slice(0, -1);
    if (cs.incident) {
      cs.incident.cumulative -= e.net;
      cs.incident.txids = cs.incident.txids.filter((t) => t !== txid);
      if (!cs.incident.txids.length) cs.incident = undefined;
    }
  }
  return rec.alerts.map((id) => statusAlert(s, txid, 0, 'dropped', id));
}
