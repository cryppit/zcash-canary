// The whale-drain tier: zeckzodel's single-transaction filter (forum t/60424 posts 25, 29 and 31) as its own quiet alert
// next to the current rules, which it does not change. Pure and deterministic, like the engine.
// Rules 1-4 are checked on what the watcher already knows, before the engine moves any balance (whaleCandidate); they
// pass about once a day (1 of 1,129 spends on the replayed day), and only then does the watcher read the address's
// history, from which rules 5 and 6 are judged (Ledger, whaleJudge). Semantics are those of the offline replay
// (canary-watch backtest/zeckzodel filter-v2.ts judge, with filter.ts's readings), plus the 89.9-90% band of post 29 and
// minus its exchange skip: the watcher stays addresses-only, with no labels (founder, 2 Jan 2027).
//  1 every transparent input is one watched address A: no other address, no PQ input, no shielded value going in
//  2 A held at least 1,000 ZEC just before
//  3 at most 2 outputs, the value going into the shielded pool counting as one
//  4 the largest output is at least 99.9% of that balance (max_transfer), or 89.9% up to 90% (whitehat_split: a thief
//    leaving 10% behind, as in the backtest's 2026 hot-wallet theft at 89.9995%); integer basis points, rounded down
//  5 that output is not A, and A never paid it before (the shielded pool and unreadable scripts are never "paid before")
//  6 A sent before and its last send moved more than 0.01 ZEC (theft shape), or A never sent (bunker shape); a last send
//    of 0.01 ZEC or less (an owner's probe) is neither, and nothing is raised
import { receiptOf, unitOf, isWatched, ZEC, type Alert, type Destination, type State, type Tx, type Zat } from './engine.ts';
import type { Parsed } from './txparse.ts';

export const WHALE = { minBalance: 1_000n * ZEC, maxOutputs: 2, maxTransferBp: 9_990n, splitBp: [8_990n, 9_000n], residue: ZEC / 100n } as const;
export type Shape = 'theft' | 'bunker';
export type WhaleReason = 'max_transfer' | 'whitehat_split';

/** What the alert needs, fixed when rules 1-4 pass. `to`: the dominant output's address (null: the shielded pool or a
 * script with no address). `balance`: A's coins just before the transaction. */
export interface WhaleCandidate {
  txid: string; height: number; seen: Tx['seen']; address: string; cluster: string; balance: Zat;
  amountZat: Zat; to: string | null; destination: Destination; shareBp: number; whaleReason: WhaleReason;
}
/** The watcher's facts about the transaction and the address that the engine's Tx does not carry. `inputsRead`: every
 * transparent input was resolved to its address (an unread input could be anyone's). `balanceOf`: the address's coins
 * just before this transaction; asked only once rules 1 and 3 pass, since it sums the coin index. */
export interface WhaleFacts { inputsRead: boolean; pqInputs: boolean; balanceOf(address: string): Zat }

/** Rules 1-4, and the self half of rule 5 (it needs no history). Reads `s`, never changes it: call it before apply(). */
export function whaleCandidate(s: State, tx: Tx, f: WhaleFacts): WhaleCandidate | null {
  const A = tx.inputs[0]?.address;
  if (A === undefined || !f.inputsRead || f.pqInputs || tx.shieldedOut !== 0n) return null;
  if (!tx.inputs.every((i) => i.address === A) || !isWatched(s, A)) return null; // two addresses: never, watched or not
  if (tx.outputs.length === 0 || tx.outputs.length > WHALE.maxOutputs) return null;
  const balance = f.balanceOf(A);
  if (balance < WHALE.minBalance) return null;
  // The largest output; the first of equals (a stable sort, as the replay). Two equal outputs can't reach 89.9% anyway.
  const dom = tx.outputs.reduce((m, o) => (o.value > m.value ? o : m));
  const bp = (dom.value * 10_000n) / balance;
  const whaleReason: WhaleReason | null = bp >= WHALE.maxTransferBp ? 'max_transfer'
    : bp >= WHALE.splitBp[0] && bp < WHALE.splitBp[1] ? 'whitehat_split' : null;
  if (!whaleReason || dom.address === A) return null; // a wallet keeping 89.99% as change is not moving it anywhere
  const destination: Destination = dom.pool !== 'transparent' && dom.pool !== 'pq' ? 'shielded' : dom.fresh ? 'fresh' : 'known';
  return { txid: tx.txid, height: tx.height, seen: tx.seen, address: A, cluster: unitOf(s, A)!, balance,
    amountZat: dom.value, to: dom.address, destination, shareBp: Number(bp), whaleReason };
}

/** One earlier send by the address: a transaction that spent at least one of its coins; `net` is what left (spent minus
 * change back), `to` the other addresses it paid. */
export interface Send { txid: string; height: number; net: Zat; to: Set<string> }

/** Rules 5 (paid before) and 6 on the address's earlier sends, oldest first: the shape, or null for no alert. */
export function whaleJudge(c: Pick<WhaleCandidate, 'address' | 'to'>, sends: Send[]): Shape | null {
  if (c.to !== null && (c.to === c.address || sends.some((x) => x.to.has(c.to!)))) return null;
  const last = sends.at(-1);
  if (!last) return 'bunker';
  return last.net > WHALE.residue ? 'theft' : null;
}

/** The address's ledger from its own history alone (a coin it spends is always an output of an earlier transaction in
 * that history), fed in height order as the server streams it. Keeps the unspent coins and the sends, never the raw
 * transactions, so a long history costs little memory. A height lower than the last is refused: the ledger would be
 * wrong, and the caller treats the history as unread. */
export class Ledger {
  balance: Zat = 0n;
  sends: Send[] = [];
  private coins = new Map<string, Zat>(); // unspent: "txid:index" -> value
  private last = 0;
  private address: string;
  constructor(address: string) { this.address = address; }
  add(height: number, p: Parsed): void {
    if (height < this.last) throw new Error(`history out of order: height ${height} after ${this.last}`);
    this.last = height;
    let spent = 0n, back = 0n;
    for (const i of p.inputs) {
      const k = `${i.prevTxid}:${i.prevIndex}`, v = this.coins.get(k);
      if (v !== undefined) { spent += v; this.coins.delete(k); }
    }
    for (const o of p.outputs) if (o.address === this.address) { this.coins.set(`${p.txid}:${o.index}`, o.value); back += o.value; }
    this.balance += back - spent;
    if (spent > 0n) this.sends.push({ txid: p.txid, height, net: spent - back,
      to: new Set(p.outputs.map((o) => o.address).filter((a): a is string => !!a && a !== this.address)) });
  }
}
/** The ledger of a whole history in any order: sorted by height, keeping the server's order within a block. */
export function ledger(address: string, txs: Array<{ height: number; parsed: Parsed }>): Ledger {
  const L = new Ledger(address);
  for (const t of [...txs].sort((a, b) => a.height - b.height)) L.add(t.height, t.parsed);
  return L;
}

/** The whale_drain alert, in the existing format, registered with its transaction so that a later "confirmed" or
 * "dropped" covers it like the engine's own alerts. Its status is the transaction's status now: a read that finished
 * after the block came gives a confirmed alert and no separate status update. */
export function whaleAlert(s: State, c: WhaleCandidate, r: { history: 'checked' | 'unchecked'; shape?: Shape }): Alert {
  const rec = s.seen.get(c.txid);
  const status = rec?.status ?? (c.seen === 'block' ? 'confirmed' : 'mempool');
  const id = `${c.txid}:whale_drain:${c.cluster}`;
  const a: Alert = { id, rule: 'whale_drain', cluster: c.cluster, height: c.height, status, sources: [c.address], txids: [c.txid],
    amountZat: c.amountZat, destination: c.destination, ...(r.shape ? { shape: r.shape } : {}), whaleReason: c.whaleReason, shareBp: c.shareBp,
    history: r.history, receipt: '' };
  // The engine's receipt fields, plus what this tier decided and its own settings (kept out of Config, so adding the tier
  // leaves the configHash, and with it every current rule's receipt and saved checkpoint, as they were).
  a.receipt = receiptOf({ rule: a.rule, cluster: a.cluster, txids: a.txids, amountZat: a.amountZat, shape: a.shape, whaleReason: a.whaleReason,
    shareBp: a.shareBp, history: a.history, whale: WHALE, config: s.configHash });
  if (rec && !rec.alerts.includes(id)) rec.alerts.push(id);
  return a;
}
