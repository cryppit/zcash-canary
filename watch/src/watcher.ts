// Step 4: the always-on watcher's core. Takes mempool sightings and blocks from several servers, keeps the UTXO index of
// watched addresses, resolves what each transaction spends, looks up "fresh" only when it matters, feeds
// the rules engine, confirms a block only when `agree` servers report the same hash, and reports expired mempool
// transactions as dropped. No network of its own: chain lookups and the parser are ports, so it is tested offline.
// checkpoint() saves everything it needs to resume at the safe height after a restart (see restore()).
// An address we don't watch that spends alongside a watched one joins that wallet (forum t/60424 post 23): its input is
// read from the previous transaction, the alert goes out, then one GetAddressUtxos call pulls its other unspent coins.
// The server answers at its own tip, which can be ahead of the block being read, so a coin it already shows as spent is
// caught by reading the inputs of every transaction up to the highest height any server has reported.
// Whale drains (src/whale.ts): rules 1-4 are checked before the engine moves the balance, and only for a candidate is
// the address's history read, one read at a time and capped, on its own queue: that alert goes out after the read,
// never holding up the current rules' alerts or the next block.
import { createHash } from 'node:crypto';
import { apply, credit, dropped, forget, isWatched, type Alert, type State, type Tx, type Watch } from './engine.ts';

const FRESH_CACHE_MAX = 50_000; // addresses known to have history; a busy wallet pays thousands of new ones a day
/** Previous transactions read for one transaction's unknown inputs; more are counted (prevoutSkipped), not read. */
export const PREVOUT_MAX = 64;
/** Coins one pull takes; a fuller answer is counted (pullsCut): the wallet's balance then reads low. */
export const PULL_MAX = 5_000;
/** A failed pull is retried per address after 2, 4, 8 ... (at most 64) blocks, and given up after this many retries. */
export const PULL_TRIES = 8;
const PULL_BACKOFF_MAX = 64;
const CREDITED_MAX = 50_000; // coins counted ahead of their own transaction; forgetting one only risks counting it twice
/** A whale candidate's history is read only up to this many transactions and this long; past either cap the alert goes
 * out marked "unchecked". The largest history the offline replay read (654 reads: 5 cases and the 300 addresses of one
 * day) had 23,283 transactions. The backtest's hot wallet had 13,510 before its 2026 theft; they took 74 s live (2 Jan
 * 2027, through zec.rocks' 30 s calls), so 30,000 take about 3 minutes and the count, not the clock, is what normally
 * stops a read. The ledger keeps coins and sends, not raw transactions, so a long read costs little memory. */
export const WHALE_HISTORY_MAX_TXS = 30_000;
export const WHALE_HISTORY_MAX_MS = 240_000;
import { parseRaw, type Parsed } from './txparse.ts';
import { Ledger, whaleAlert, whaleCandidate, whaleDecide, whaleRegister, whaleStatus, type WhaleCandidate } from './whale.ts';
import { decode, encode } from './checkpoint.ts';

export interface PulledUtxo { txid: string; index: number; address: string; value: bigint; height: number }
export interface HistoryTx { height: number; hex: string }
export interface Chain {
  getTransaction(txid: string): Promise<string>;                  // raw hex
  hasHistoryBefore(address: string, height: number): Promise<boolean>; // any mined transaction touching it below `height`
  /** The unspent coins of these t-addresses at the server's tip (GetAddressUtxos), from a server whose tip is at least
   * `minHeight`, and that tip. The backtest has none: no pulls. */
  getAddressUtxos?(addresses: string[], minHeight: number): Promise<{ tip: number; utxos: PulledUtxo[] }>;
  /** Every mined transaction touching the t-address with height in [from, to], in height order (GetTaddressTxids), as
   * a stream the watcher stops early at its caps (return() must close it at once). None: no whale tier (the backtest). */
  addressHistory?(address: string, from: number, to: number): AsyncIterable<HistoryTx>;
}
export interface Utxo { txid: string; index: number; address: string; value: bigint }
export interface Counts {
  mempoolTxs: number; blockTxs: number; watchedSpends: number; deposits: number; freshLookups: number;
  // Joining co-spenders (absent in checkpoints from before 30 Dec 2026).
  joined?: number; prevoutLookups?: number; prevoutErrors?: number; prevoutSkipped?: number; pulls?: number; pullErrors?: number; pullsCut?: number;
  pullsAbandoned?: number;
  whaleReads?: number; whaleUnchecked?: number; // whale candidates whose history was read, and those past a cap or unreadable
  whaleErrors?: number; // whale alerts that failed to go out (logged; kept for the next start)
}
type Count = keyof Counts;
/** offHash: times this server reported a block that differs from the one the others confirmed at that height. */
export interface HostHealth { height: number; errors: number; offHash: number }
/** safeHeight: every block up to it is confirmed and handled; a restart resumes from the block after it. */
export interface Health { confirmedHeight: number; safeHeight: number; disagreements: number; reorgs?: number; counts: Counts; hosts: Record<string, HostHealth> } // reorgs: confirmed blocks later replaced
export interface WatcherOptions {
  engine: State; chain: Chain; utxos: Utxo[]; agree: number; emit(a: Alert): void; parse?: (hex: string) => Parsed;
  /** The last height already handled before this run (the live tip at start); unset: the first confirmed block - 1. */
  startHeight?: number;
  /** Caps on a whale candidate's history read (defaults WHALE_HISTORY_MAX_TXS and WHALE_HISTORY_MAX_MS). */
  whale?: { maxTxs?: number; maxMs?: number };
  /** Where the watcher reports a failure it would otherwise have to swallow (a whale alert that could not go out). */
  log?: (msg: string) => void;
}

const key = (txid: string, index: number) => `${txid}:${index}`;
export class CheckpointMismatch extends Error {}
const watchHash = (w: Map<string, Watch>) => createHash('sha256')
  .update(JSON.stringify([...w.values()].map((x) => [x.address, x.cluster]).sort())).digest('hex');
type Block = { hashes: Map<string, string>; confirmed: string | null; disagreed: boolean };

export class Watcher {
  private o: WatcherOptions;
  private parse: (hex: string) => Parsed;
  private index = new Map<string, { address: string; value: bigint }>();
  private spentBy = new Map<string, Array<[string, { address: string; value: bigint }]>>(); // txid -> index entries it removed
  private built = new Map<string, Tx>();
  private mempool = new Map<string, { hex: string; expiry: number }>();
  private blocks = new Map<number, Block>();
  private safe: number | null = null;
  private freshCache = new Map<string, boolean>();
  private pending = new Map<string, { tries: number; next: number }>(); // joined t-addresses whose pull failed: retry at `next`
  private spentIn = new Map<string, string[]>(); // every coin each transaction we built spends, read or not
  private spentAll = new Set<string>();           // the same, as one set
  private credited = new Set<string>();           // coins counted before their own transaction was read (pull, earlier read)
  private rescueUntil = 0; // unknown inputs are read up to this height (and while a pull is pending)
  private cur?: { height: number; handled: Set<string> }; // the block being read and its transactions done so far
  private queue: Promise<unknown> = Promise.resolve();
  private whalePending = new Map<string, WhaleCandidate>(); // candidates whose history read has not finished (checkpointed)
  private whaleQueue: Promise<unknown> = Promise.resolve();
  private h: Health = { confirmedHeight: 0, safeHeight: 0, disagreements: 0, reorgs: 0, counts: { mempoolTxs: 0, blockTxs: 0, watchedSpends: 0, deposits: 0, freshLookups: 0,
    joined: 0, prevoutLookups: 0, prevoutErrors: 0, prevoutSkipped: 0, pulls: 0, pullErrors: 0, pullsCut: 0, pullsAbandoned: 0 }, hosts: {} };
  private bump(k: Count, n = 1) { this.h.counts[k] = (this.h.counts[k] ?? 0) + n; }

  constructor(o: WatcherOptions) {
    this.o = o; this.parse = o.parse ?? parseRaw;
    for (const u of o.utxos) this.index.set(key(u.txid, u.index), { address: u.address, value: u.value });
    if (o.startHeight !== undefined) { this.safe = o.startHeight; this.h.safeHeight = o.startHeight; }
  }

  /** Everything needed to resume: engine state, coin index, pending watched transactions, recent blocks, health. */
  checkpoint(): Promise<string> {
    return this.serial(async () => {
      const e = this.o.engine;
      const mempool = [...this.mempool].filter(([txid]) => this.built.has(txid)); // only transactions that touched the watch
      return encode({ v: 1, configHash: e.configHash, watchHash: watchHash(e.watch), safe: this.safe,
        engine: { clusters: e.clusters, seen: e.seen, alias: e.alias, joined: e.joined }, index: this.index,
        pending: this.pending, rescueUntil: this.rescueUntil, spentIn: this.spentIn, credited: this.credited,
        spentBy: new Map([...this.spentBy].filter(([txid]) => this.mempool.has(txid))), built: this.built, mempool: new Map(mempool),
        freshCache: this.freshCache, blocks: this.blocks, health: this.h, whale: this.whalePending });
    });
  }

  /** Resumes from checkpoint() text. `o.engine` must be built from the same rules and watch list, else CheckpointMismatch
   * (start fresh instead: a changed list means the saved balances and incidents are for different addresses). */
  static restore(text: string, o: WatcherOptions): Watcher {
    const s = decode(text) as {
      v: number; configHash: string; watchHash: string; safe: number | null; engine: Pick<State, 'clusters' | 'seen'> & Partial<Pick<State, 'alias' | 'joined'>>;
      pending?: Watcher['pending']; rescueUntil?: number; spentIn?: Watcher['spentIn']; credited?: Watcher['credited'];
      index: Watcher['index']; spentBy: Watcher['spentBy']; built: Watcher['built']; mempool: Watcher['mempool'];
      freshCache: Watcher['freshCache']; blocks: Watcher['blocks']; health: Health; whale?: Watcher['whalePending'];
    };
    if (s.v !== 1) throw new CheckpointMismatch(`checkpoint version ${s.v}`);
    if (s.configHash !== o.engine.configHash) throw new CheckpointMismatch('the rule settings changed since the checkpoint');
    if (s.watchHash !== watchHash(o.engine.watch)) throw new CheckpointMismatch('the watch list changed since the checkpoint');
    Object.assign(o.engine, s.engine);
    const w = new Watcher({ ...o, utxos: [], startHeight: undefined });
    Object.assign(w, { index: s.index, spentBy: s.spentBy, built: s.built, mempool: s.mempool, freshCache: s.freshCache,
      blocks: s.blocks, safe: s.safe, h: s.health, pending: s.pending ?? new Map(), rescueUntil: s.rescueUntil ?? 0,
      spentIn: s.spentIn ?? new Map(), spentAll: new Set([...(s.spentIn ?? new Map<string, string[]>()).values()].flat()), credited: s.credited ?? new Set(),
      whalePending: s.whale ?? new Map() });
    for (const c of [...w.whalePending.values()]) w.whaleRead(c); // reads cut off by the stop are made again
    return w;
  }
  health(): Health { return structuredClone(this.h); }
  /** How much the watcher is holding in memory (logged, and checked by the tests). */
  sizes() { return { built: this.built.size, seen: this.o.engine.seen.size, freshCache: this.freshCache.size, index: this.index.size, joined: this.o.engine.joined.size }; }
  private host(host: string): HostHealth { return (this.h.hosts[host] ??= { height: 0, errors: 0, offHash: 0 }); }
  error(host: string) { this.host(host).errors++; }

  /** Events are handled one at a time, in arrival order, so the engine sees a single deterministic sequence. */
  private serial<T>(f: () => Promise<T>): Promise<T> { const p = this.queue.then(f); this.queue = p.catch(() => {}); return p; }

  onMempool(_host: string, hex: string, tipHeight: number): Promise<void> {
    return this.serial(async () => {
      const p = this.parse(hex);
      if (this.built.has(p.txid) || this.mempool.has(p.txid)) return;
      this.mempool.set(p.txid, { hex, expiry: p.expiryHeight });
      this.h.counts.mempoolTxs++;
      await this.process(p, 'mempool', tipHeight);
    });
  }

  onBlock(host: string, height: number, hash: string, txids: string[]): Promise<void> {
    return this.serial(async () => {
      const hs = this.host(host);
      hs.height = Math.max(hs.height, height);
      const b = this.blocks.get(height) ?? { hashes: new Map<string, string>(), confirmed: null, disagreed: false };
      this.blocks.set(height, b);
      const before = b.hashes.get(host);
      b.hashes.set(host, hash);
      // One disagreement per height, however many servers differ; a health signal only, never an outflow alert.
      if (!b.disagreed && new Set(b.hashes.values()).size > 1) { b.disagreed = true; this.h.disagreements++; }
      if (b.confirmed) {
        if (hash === b.confirmed) return;
        if (hash !== before) hs.offHash++;
        // A reorg: enough servers now agree on a different block at a height already confirmed. Read the replacement like a
        // new block: transactions already applied are idempotent, new ones are applied, and a mempool transaction mined
        // only in the replacement confirms instead of later reading "dropped". (A transaction only in the orphaned block
        // keeps its "confirmed" status: undoing it is a known limit; it is almost always mined again soon after.)
        if ([...b.hashes.values()].filter((x) => x === hash).length < this.o.agree) return;
        this.h.reorgs = (this.h.reorgs ?? 0) + 1;
        b.confirmed = null;
      }
      if ([...b.hashes.values()].filter((x) => x === hash).length < this.o.agree) return;
      // Every transaction first; only then is the block done. If a lookup or parse fails, this throws with the block
      // still unconfirmed, so the next report of the height retries it (transactions already applied are idempotent).
      this.cur = { height, handled: new Set() };
      try {
        for (const txid of txids.slice(1)) { // the first transaction is the coinbase
          const hex = this.mempool.get(txid)?.hex ?? (await this.o.chain.getTransaction(txid));
          if (!this.mempool.has(txid) && !this.built.has(txid)) this.h.counts.blockTxs++;
          await this.process(this.parse(hex), 'block', height);
          this.mempool.delete(txid);
          this.cur.handled.add(txid);
        }
      } finally { this.cur = undefined; }
      b.confirmed = hash;
      for (const [other, x] of b.hashes) if (x !== hash) this.host(other).offHash++;
      this.h.confirmedHeight = Math.max(this.h.confirmedHeight, height);
      if (this.safe === null) this.safe = height - 1;
      while (this.blocks.get(this.safe + 1)?.confirmed) this.safe++;
      this.h.safeHeight = this.safe;
      // Expiry only up to the safe height: a block below it may still confirm and contain the transaction.
      for (const [txid, m] of [...this.mempool]) {
        if (m.expiry === 0 || m.expiry > this.safe) continue;
        this.mempool.delete(txid);
        for (const [k, v] of this.spentBy.get(txid) ?? []) this.index.set(k, v);
        this.unspend(txid);
        const wc = this.whalePending.get(txid);
        if (wc) wc.lastStatus = 'dropped';
        for (const a of dropped(this.o.engine, txid)) this.o.emit(a);
      }
      // Forget transactions settled more than two days below the safe height: a reorg that deep does not happen, and
      // without this the checkpoint grows by every busy wallet's sends, forever.
      const keepFrom = this.safe - 2 * this.o.engine.config.incidentBlocks;
      for (const [txid, t] of this.built) if (t.height < keepFrom && !this.mempool.has(txid)) {
        this.built.delete(txid); forget(this.o.engine, txid); this.unspend(txid); this.spentBy.delete(txid);
      }
      // Keep every block above the safe height (a stuck height must not lose the confirmed blocks after it).
      for (const old of [...this.blocks.keys()]) if (old < Math.min(this.safe ?? height, height - 200)) this.blocks.delete(old);
      // Pulls that failed earlier: each address on its own, when its wait is over.
      for (const [a, p] of [...this.pending]) if (this.safe >= p.next) await this.pull([a], height);
    });
  }

  private unspend(txid: string) {
    for (const k of this.spentIn.get(txid) ?? []) this.spentAll.delete(k);
    this.spentIn.delete(txid);
  }
  private remember(k: string) {
    this.credited.add(k);
    for (const x of this.credited) { if (this.credited.size <= CREDITED_MAX) break; this.credited.delete(x); }
  }

  /** Unknown inputs are read from their previous transactions in a transaction that spends a watched coin, and in every
   * transaction while a joined address's coins may be missing from the index (see the header). */
  private rescuing(height: number): boolean {
    return !!this.o.chain.getAddressUtxos && (this.pending.size > 0 || height <= this.rescueUntil);
  }

  /** Resolves once every whale history read queued so far has finished and its alert, if any, has gone out. */
  async whaleSettled(): Promise<void> {
    for (;;) { const q = this.whaleQueue; await q; if (q === this.whaleQueue) return; }
  }

  /** Queues the history read for a whale candidate; its alert is emitted when the read ends (see src/whale.ts). It
   * leaves the pending list (and the checkpoint) only once the alert went out or was decided against: one whose emit
   * failed is logged, counted, and made again at the next start. Nothing is raised for a transaction dropped meanwhile. */
  private whaleRead(c: WhaleCandidate) {
    this.whalePending.set(c.txid, c);
    const e = this.o.engine;
    const run = async () => {
      const h = await this.whaleHistory(c);
      this.bump('whaleReads');
      if (!h) this.bump('whaleUnchecked');
      const d = whaleDecide(c, h), status = whaleStatus(e, c);
      if (d && status !== 'dropped') { const a = whaleAlert(e, c, d, status); this.o.emit(a); whaleRegister(e, a); }
      this.whalePending.delete(c.txid);
    };
    const p = this.whaleQueue.then(run);
    this.whaleQueue = p.catch((err: unknown) => {
      this.bump('whaleErrors');
      this.o.log?.(`whale drain ${c.txid}: the alert did not go out (${err instanceof Error ? err.message : String(err)}); kept for the next start`);
    });
  }

  /** The candidate address's ledger (balance and sends) from its whole history before its transaction's height; null
   * when the history can't be read in full within the caps (a failure, a stream out of order, more than maxTxs, or
   * past maxMs). */
  private async whaleHistory(c: WhaleCandidate): Promise<Ledger | null> {
    const get = this.o.chain.addressHistory;
    if (!get) return null;
    const maxTxs = this.o.whale?.maxTxs ?? WHALE_HISTORY_MAX_TXS, maxMs = this.o.whale?.maxMs ?? WHALE_HISTORY_MAX_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((r) => { timer = setTimeout(() => r('late'), maxMs); });
    let it: AsyncIterator<HistoryTx> | undefined;
    try {
      it = get(c.address, 1, c.height - 1)[Symbol.asyncIterator]();
      const L = new Ledger(c.address);
      for (let n = 0; ; n++) {
        const next = it.next();
        next.catch(() => {}); // a read that loses the race may still fail later
        const r = await Promise.race([next, late]);
        if (r === 'late') return null;
        if (r.done) { it = undefined; return L; }
        if (n >= maxTxs) return null;
        L.add(r.value.height, this.parse(r.value.hex));
      }
    } catch { return null; } finally {
      clearTimeout(timer);
      if (it?.return) void Promise.resolve(it.return()).catch(() => {}); // stop the stream without waiting for it
    }
  }

  /** One GetAddressUtxos call for newly joined t-addresses, after the alert, answered by a server whose tip is at least the
   * height we have read (a server behind us would list coins we have seen spent, and miss ones we have seen arrive).
   * Every unspent coin it lists is taken, whatever its height, except coins already indexed, spent by a transaction we
   * built, or counted already. A coin from a block not read yet is remembered as counted, so reading it adds nothing. */
  private async pull(addresses: string[], height: number) {
    const get = this.o.chain.getAddressUtxos;
    if (!get || !addresses.length) return;
    const e = this.o.engine;
    const minHeight = Math.max(this.h.confirmedHeight, this.safe ?? 0, this.cur?.height ?? 0);
    this.bump('pulls');
    let got: { tip: number; utxos: PulledUtxo[] };
    try {
      got = await get(addresses, minHeight);
      if (got.tip < minHeight) throw new Error(`the server's tip ${got.tip} is below ${minHeight}`);
    } catch {
      this.bump('pullErrors');
      for (const a of addresses) {
        const p = this.pending.get(a) ?? { tries: 0, next: 0 };
        p.tries++;
        if (p.tries > PULL_TRIES) { this.pending.delete(a); this.bump('pullsAbandoned'); continue; }
        p.next = (this.safe ?? height) + Math.min(PULL_BACKOFF_MAX, 2 ** p.tries);
        this.pending.set(a, p);
      }
      return;
    }
    for (const a of addresses) this.pending.delete(a);
    if (got.utxos.length >= PULL_MAX) this.bump('pullsCut');
    const tip = Math.max(height, got.tip, ...Object.values(this.h.hosts).map((x) => x.height));
    this.rescueUntil = Math.max(this.rescueUntil, tip + 1);
    for (const u of got.utxos) {
      const k = key(u.txid, u.index);
      if (!e.joined.has(u.address) || this.index.has(k) || this.spentAll.has(k) || this.credited.has(k)) continue;
      this.index.set(k, { address: u.address, value: u.value });
      credit(e, u.address, u.value);
      this.remember(k);
    }
  }

  /** "New" = no history before one incident window (a day) ago: an address pre-warmed with a tiny test earlier today
   * still counts as new (the 25 Nov 2026 49,000 ZEC deshield landed on an address warmed by 0.14 and 1 ZEC tests). */
  private async fresh(address: string, height: number): Promise<boolean> {
    const c = this.freshCache.get(address);
    if (c === false) return false; // known before the cutoff stays known
    this.h.counts.freshLookups++;
    const known = await this.o.chain.hasHistoryBefore(address, Math.max(1, height - this.o.engine.config.incidentBlocks));
    if (known) {
      this.freshCache.set(address, false);
      for (const a of this.freshCache.keys()) { if (this.freshCache.size <= FRESH_CACHE_MAX) break; this.freshCache.delete(a); } // forgetting only costs a lookup
    }
    return !known;
  }

  private async process(p: Parsed, seen: 'mempool' | 'block', height: number) {
    const e = this.o.engine;
    const prior = this.built.get(p.txid);
    if (prior) {
      const wc = this.whalePending.get(p.txid); // its history still being read: remember what happened, in case the engine forgets
      if (wc && seen === 'block') wc.lastStatus = 'confirmed';
      for (const a of apply(e, { ...prior, seen, height })) this.o.emit(a);
      return;
    }

    type Entry = { k: string; v: { address: string; value: bigint } };
    const resolved = p.inputs.map((i) => ({ k: key(i.prevTxid, i.prevIndex), v: this.index.get(key(i.prevTxid, i.prevIndex)) }))
      .filter((x): x is Entry => !!x.v);
    // The other inputs: from their previous transactions, when they share a spend with a watched coin (they join its
    // wallet) or may be a joined address's coin the index is missing. A coin that is not a watch-list address's own is new
    // to its wallet's balance (credit).
    const extra: Entry[] = [];
    const unknown = p.inputs.filter((i) => !this.index.has(key(i.prevTxid, i.prevIndex)));
    if (unknown.length && (resolved.length || this.rescuing(height))) {
      const prevs = [...new Set(unknown.map((i) => i.prevTxid))];
      if (prevs.length > PREVOUT_MAX) this.bump('prevoutSkipped', prevs.length - PREVOUT_MAX);
      const got = new Map<string, Parsed>();
      await Promise.all(prevs.slice(0, PREVOUT_MAX).map(async (t) => {
        this.bump('prevoutLookups');
        try { got.set(t, this.parse(this.mempool.get(t)?.hex ?? (await this.o.chain.getTransaction(t)))); } catch { this.bump('prevoutErrors'); }
      }));
      for (const i of unknown) {
        const o = got.get(i.prevTxid)?.outputs[i.prevIndex];
        if (!o?.address) continue;
        if (!resolved.length && !e.joined.has(o.address)) continue; // a rescue read keeps only joined addresses' coins
        extra.push({ k: key(i.prevTxid, i.prevIndex), v: { address: o.address, value: o.value } });
      }
    }
    const spends = [...resolved, ...extra];
    const watchedOut = p.outputs.filter((o) => isWatched(e, o.address));
    const deshield = p.shieldedOut >= e.config.deshieldFloor;
    if (!spends.length && !deshield && !watchedOut.length) return;
    if (spends.length) this.h.counts.watchedSpends++; else if (watchedOut.length) this.h.counts.deposits++;

    const inputs: Tx['inputs'] = [...resolved.map((r) => ({ address: r.v.address, value: r.v.value })),
      ...extra.map((r) => ({ address: r.v.address, value: r.v.value, ...(e.watch.has(r.v.address) ? {} : { credit: true }) }))];
    const before = new Set(inputs.filter((i) => isWatched(e, i.address)).map((i) => i.address));
    // Look-alike dust needs the sender: resolve the first input's address from its previous transaction.
    if (!spends.length && watchedOut.some((o) => o.value <= e.config.dustMax) && p.inputs.length) {
      const prev = this.parse(await this.o.chain.getTransaction(p.inputs[0].prevTxid)).outputs[p.inputs[0].prevIndex];
      if (prev?.address) inputs.push({ address: prev.address, value: prev.value });
    }
    const needFresh = spends.length > 0 || deshield;
    const joining = new Set(spends.length ? inputs.map((i) => i.address) : []); // every input joins: not a new address
    const outputs: Tx['outputs'] = [];
    for (const o of p.outputs) {
      const watched = isWatched(e, o.address) || (!!o.address && joining.has(o.address));
      const isFresh = needFresh && !watched && !!o.address && (o.pq ? true : await this.fresh(o.address, height));
      const counted = this.credited.has(key(p.txid, o.index));
      outputs.push({ address: o.address, pool: o.pq ? 'pq' : 'transparent', value: o.value, fresh: isFresh, ...(counted ? { counted } : {}) });
    }
    if (p.shieldedIn > 0n) outputs.push({ address: null, pool: 'ironwood', value: p.shieldedIn, fresh: false }); // since NU8 new shielding goes to Ironwood (ZIP 219)
    const tx: Tx = { txid: p.txid, height, seen, inputs, outputs, shieldedOut: p.shieldedOut };
    this.built.set(p.txid, tx);
    // The whale pre-filter on the balance just before as the watcher counts it: the address's coins in the index (this
    // transaction's still in it) plus its inputs read from previous transactions. Not the engine's wallet balance: that
    // one sums every address of a joined wallet and leaves sends under 5 ZEC out. The history read decides rules 2 and 4.
    const whale = this.o.chain.addressHistory ? whaleCandidate(e, tx, { inputsRead: spends.length === p.inputs.length, pqInputs: p.inputs.some((i) => i.pq),
      balanceOf: (a) => { let t = 0n; for (const c of this.index.values()) if (c.address === a) t += c.value; for (const r of extra) if (r.v.address === a) t += r.v.value; return t; } }) : null;

    this.spentBy.set(p.txid, spends.map((r) => [r.k, r.v])); // a drop puts them all back in the index
    const ins = p.inputs.map((i) => key(i.prevTxid, i.prevIndex)); // read or not: a pull must never bring them back
    this.spentIn.set(p.txid, ins); for (const k of ins) this.spentAll.add(k);
    for (const r of resolved) this.index.delete(r.k);
    for (const r of extra) if (!e.watch.has(r.v.address)) this.remember(r.k); // credited below: counted from now on
    for (const a of apply(e, tx)) this.o.emit(a);
    if (whale) this.whaleRead(whale);
    for (const o of p.outputs) {
      const k = key(p.txid, o.index);
      if (o.address && isWatched(e, o.address) && !this.spentAll.has(k)) this.index.set(k, { address: o.address, value: o.value });
    }
    // New joins: count them, then pull their other coins (t-addresses only: a PQ coin carries a commitment, not an address).
    const joinedNow = [...new Set(inputs.map((i) => i.address))].filter((a) => !before.has(a) && e.joined.has(a));
    if (joinedNow.length) this.bump('joined', joinedNow.length);
    await this.pull(joinedNow.filter((a) => !a.startsWith('pq:')), height);
  }
}
