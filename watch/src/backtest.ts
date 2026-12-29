// Step 6: replay a real case through the same watcher and engine the live service runs. The watched sources' coins are
// rebuilt from the case transactions' own inputs (whatever an earlier case transaction created is indexed live, as it
// would be), and each transaction is fed as a confirmed block at its real height, so freshness lookups ask the chain
// about history before that height.
import { DEFAULTS, initState, type Alert, type ClusterSeed, type Config, type Watch } from './engine.ts';
import { parseRaw, type Parsed } from './txparse.ts';
import { Watcher, type Chain, type Utxo } from './watcher.ts';

export interface CaseTx { txid: string; height: number; role: string }
export interface Case { id: string; watch: Watch[]; txs: CaseTx[]; balanceBeforeZat?: Record<string, string> }
export interface ReplayResult {
  id: string; alerts: Alert[]; seededUtxos: Utxo[]; seedBalance: Record<string, bigint>; notes: string[];
  firstMove: { txid: string; height: number; alerted: boolean; byRule: string | null } | null;
}

export async function replay(c: Case, chain: Chain, parse: (hex: string) => Parsed = parseRaw, config: Config = DEFAULTS): Promise<ReplayResult> {
  const notes: string[] = [];
  const watched = new Set(c.watch.map((w) => w.address));
  const ordered = [...c.txs].sort((a, b) => a.height - b.height);
  const parsed = new Map<string, Parsed>();
  for (const t of ordered) parsed.set(t.txid, parse(await chain.getTransaction(t.txid)));
  const created = new Set(ordered.map((t) => t.txid));
  const seededUtxos: Utxo[] = [];
  const seen = new Set<string>();
  for (const t of ordered) for (const i of parsed.get(t.txid)!.inputs) {
    const k = `${i.prevTxid}:${i.prevIndex}`;
    if (created.has(i.prevTxid) || seen.has(k)) continue;
    const prev = parse(await chain.getTransaction(i.prevTxid)).outputs[i.prevIndex];
    if (prev?.address && watched.has(prev.address)) { seen.add(k); seededUtxos.push({ txid: i.prevTxid, index: i.prevIndex, address: prev.address, value: prev.value }); }
  }
  const seedBalance: Record<string, bigint> = {};
  const seeds: ClusterSeed[] = [];
  for (const cluster of [...new Set(c.watch.map((w) => w.cluster))].sort()) {
    const given = c.balanceBeforeZat?.[cluster];
    const coins = seededUtxos.filter((u) => c.watch.find((w) => w.address === u.address)?.cluster === cluster).reduce((s, u) => s + u.value, 0n);
    const balance = given !== undefined ? BigInt(given) : coins;
    if (given === undefined) notes.push(`${cluster}: balance before not given; using the ${coins} zat of coins the case spends (a lower bound)`);
    seedBalance[cluster] = balance;
    seeds.push({ cluster, balance, peak30d: balance, medianDailyOutflow: 0n, dailyOutflowTxs: 0 });
  }
  const alerts: Alert[] = [];
  const w = new Watcher({ engine: initState(config, c.watch, seeds), chain, utxos: seededUtxos, agree: 1, emit: (a) => alerts.push(a),
    parse: (hex) => parsed.get(hex) ?? parse(hex) });
  const byHeight = new Map<number, string[]>();
  for (const t of ordered) byHeight.set(t.height, [...(byHeight.get(t.height) ?? []), t.txid]);
  for (const [height, txids] of byHeight) await w.onBlock('replay', height, `replay-${height}`, ['coinbase', ...txids]);
  const fm = ordered.find((t) => t.role === 'first-move') ?? ordered.find((t) => t.role === 'deshield');
  const hit = fm ? alerts.find((a) => a.txids.includes(fm.txid) && a.rule !== 'warning') : undefined;
  return { id: c.id, alerts, seededUtxos, seedBalance, notes,
    firstMove: fm ? { txid: fm.txid, height: fm.height, alerted: !!hit, byRule: hit?.rule ?? null } : null };
}
