// The whale-drain tier: zeckzodel's single-transaction filter (forum t/60424 posts 25, 29 and 31) as its own quiet alert
// next to the current rules, which it does not change. Pure and deterministic, like the engine.
// Rules 1-4 are pre-filtered on what the watcher already knows, before the engine moves any balance (whaleCandidate:
// the address's coins in the index, 0.5 points wider than each cut, since that count can differ from the chain's); they
// pass about once a day (1 of 1,129 spends on the replayed day), and only then does the watcher read the address's
// history. Rules 2 and 4 are then judged again on the balance of that history (up to the block before, as the replay
// did), and rules 5 and 6 on its sends (Ledger, whaleDecide). Semantics are those of the offline replay
// (canary-watch backtest/zeckzodel filter-v2.ts judge, with filter.ts's readings), plus the 89.9-90% band of post 29 and
// minus its exchange skip: the watcher stays addresses-only, with no labels (founder, 2 Jan 2027).
//  1 every transparent input is one watched address A: no other address, no PQ input, no shielded value going in
//  2 A held at least 1,000 ZEC just before
//  3 at most 2 outputs, the value going into the shielded pool counting as one
//  4 the largest output is at least 99.9% of that balance (max_transfer), or 89.9% to 90%, both included (whitehat_split:
//    a thief leaving 10% behind, as in the backtest's 2026 hot-wallet theft at 89.9995%; a "keep 10%" split paying its
//    fee from the change lands on exactly 90.00%); integer basis points, rounded down
//  5 that output is not A, and A never paid it before (the shielded pool and unreadable scripts are never "paid before")
//  6 A sent before and its last send moved more than 0.01 ZEC (theft shape), or A never sent (bunker shape); a last send
//    of 0.01 ZEC or less (an owner's probe) is neither, and nothing is raised
import { receiptOf, unitOf, isWatched, ZEC, type Alert, type Destination, type State, type Tx, type Zat } from './engine.ts';
import type { Parsed } from './txparse.ts';

/** splitBp: inclusive at both ends. marginBp: how much wider the pre-filter is than each cut (rule 2 by the same share). */
export const WHALE = { minBalance: 1_000n * ZEC, maxOutputs: 2, maxTransferBp: 9_990n, splitBp: [8_990n, 9_000n], residue: ZEC / 100n, marginBp: 50n } as const;
export type Shape = 'theft' | 'bunker';
export type WhaleReason = 'max_transfer' | 'whitehat_split';

/** What the alert needs, fixed when the pre-filter passes. `to`: the dominant output's address (null: the shielded pool
 * or a script with no address). `balance`, `shareBp`: on A's coins just before the transaction as the watcher counts
 * them; `whaleReason`: rule 4 exactly on that count (null: it passed only by the margin). `lastStatus`: what the watcher
 * saw happen to the transaction while its history was being read (used if the engine has forgotten it). */
export interface WhaleCandidate {
  txid: string; height: number; seen: Tx['seen']; address: string; cluster: string; balance: Zat;
  amountZat: Zat; to: string | null; destination: Destination; shareBp: number; whaleReason: WhaleReason | null;
  lastStatus?: 'confirmed' | 'dropped';
}

/** Rules 2 and 4 exactly, on one balance: the dominant output's share in basis points (rounded down) and why it passes. */
export function whaleCut(amount: Zat, balance: Zat): { shareBp: number; whaleReason: WhaleReason } | null {
  if (balance < WHALE.minBalance) return null;
  const bp = (amount * 10_000n) / balance;
  const whaleReason: WhaleReason | null = bp >= WHALE.maxTransferBp ? 'max_transfer'
    : bp >= WHALE.splitBp[0] && bp <= WHALE.splitBp[1] ? 'whitehat_split' : null;
  return whaleReason ? { shareBp: Number(bp), whaleReason } : null;
}
const m = WHALE.marginBp;
/** The pre-filter: rules 2 and 4 with the margin (a deposit earlier in the same block, or a coin missing from the index,
 * moves the watcher's count away from the history's). */
const nearCut = (amount: Zat, balance: Zat) => {
  if (balance * 10_000n < WHALE.minBalance * (10_000n - m)) return false;
  const bp = (amount * 10_000n) / balance;
  return bp >= WHALE.maxTransferBp - m || (bp >= WHALE.splitBp[0] - m && bp <= WHALE.splitBp[1] + m);
};
/** The watcher's facts about the transaction and the address that the engine's Tx does not carry. `inputsRead`: every
 * transparent input was resolved to its address (an unread input could be anyone's). `balanceOf`: the address's coins
 * just before this transaction; asked only once rules 1 and 3 pass, since it sums the coin index. */
export interface WhaleFacts { inputsRead: boolean; pqInputs: boolean; balanceOf(address: string): Zat }

/** Rules 1 and 3, the pre-filter of 2 and 4, and the self half of rule 5 (it needs no history). Reads `s`, never
 * changes it: call it before apply(). */
export function whaleCandidate(s: State, tx: Tx, f: WhaleFacts): WhaleCandidate | null {
  const A = tx.inputs[0]?.address;
  if (A === undefined || !f.inputsRead || f.pqInputs || tx.shieldedOut !== 0n) return null;
  if (!tx.inputs.every((i) => i.address === A) || !isWatched(s, A)) return null; // two addresses: never, watched or not
  if (tx.outputs.length === 0 || tx.outputs.length > WHALE.maxOutputs) return null;
  const balance = f.balanceOf(A);
  // The largest output; the first of equals (a stable sort, as the replay). Two equal outputs can't reach 89.9% anyway.
  const dom = tx.outputs.reduce((x, o) => (o.value > x.value ? o : x));
  if (balance <= 0n || !nearCut(dom.value, balance) || dom.address === A) return null; // keeping 89.99% as change moves nothing
  const destination: Destination = dom.pool !== 'transparent' && dom.pool !== 'pq' ? 'shielded' : dom.fresh ? 'fresh' : 'known';
  return { txid: tx.txid, height: tx.height, seen: tx.seen, address: A, cluster: unitOf(s, A)!, balance,
    amountZat: dom.value, to: dom.address, destination, shareBp: Number((dom.value * 10_000n) / balance), whaleReason: whaleCut(dom.value, balance)?.whaleReason ?? null };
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

/** What to raise. Read in full: rules 2 and 4 again on the history's balance (the share and reason come from it), then
 * 5 and 6 on its sends. Not read: the watcher's own count, and only if it meets the cuts without the margin. */
export type WhaleDecision =
  | { history: 'checked'; shape: Shape; shareBp: number; whaleReason: WhaleReason; balanceFrom: 'history' }
  | { history: 'unchecked'; shareBp: number; whaleReason: WhaleReason; balanceFrom: 'coins' };
export function whaleDecide(c: WhaleCandidate, h: { balance: Zat; sends: Send[] } | null): WhaleDecision | null {
  if (!h) return c.whaleReason ? { history: 'unchecked', shareBp: c.shareBp, whaleReason: c.whaleReason, balanceFrom: 'coins' } : null;
  const cut = whaleCut(c.amountZat, h.balance);
  const shape = cut ? whaleJudge(c, h.sends) : null;
  return cut && shape ? { history: 'checked', shape, ...cut, balanceFrom: 'history' } : null;
}

/** The transaction's status now; if the engine has forgotten it, what the watcher last saw, else its first sighting. */
export function whaleStatus(s: State, c: WhaleCandidate): Alert['status'] {
  return s.seen.get(c.txid)?.status ?? c.lastStatus ?? (c.seen === 'block' ? 'confirmed' : 'mempool');
}

/** The whale_drain alert, in the existing format. */
export function whaleAlert(s: State, c: WhaleCandidate, d: WhaleDecision, status: Alert['status']): Alert {
  const a: Alert = { id: `${c.txid}:whale_drain:${c.cluster}`, rule: 'whale_drain', cluster: c.cluster, height: c.height, status, sources: [c.address],
    txids: [c.txid], amountZat: c.amountZat, destination: c.destination, ...(d.history === 'checked' ? { shape: d.shape } : {}), whaleReason: d.whaleReason,
    shareBp: d.shareBp, history: d.history, balanceFrom: d.balanceFrom, receipt: '' };
  // The engine's receipt fields, plus what this tier decided and its own settings (kept out of Config, so adding the tier
  // leaves the configHash, and with it every current rule's receipt and saved checkpoint, as they were).
  a.receipt = receiptOf({ rule: a.rule, cluster: a.cluster, txids: a.txids, amountZat: a.amountZat, shape: a.shape, whaleReason: a.whaleReason,
    shareBp: a.shareBp, history: a.history, balanceFrom: a.balanceFrom, whale: WHALE, config: s.configHash });
  return a;
}

/** Registers an alert that went out with its transaction, so a later "confirmed" or "dropped" covers it like the engine's
 * own alerts. Done after it is emitted: one that failed to go out must not get status updates. */
export function whaleRegister(s: State, a: Alert): void {
  const rec = s.seen.get(a.txids[0]);
  if (rec && !rec.alerts.includes(a.id)) rec.alerts.push(a.id);
}
