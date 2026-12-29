// Step 4: the always-on watcher's core. Takes mempool sightings and blocks from several servers, keeps the UTXO index of
// watched addresses, resolves what each transaction spends, looks up "fresh" only when it matters, feeds
// the rules engine, confirms a block only when `agree` servers report the same hash, and reports expired mempool
// transactions as dropped. No network of its own: chain lookups and the parser are ports, so it is tested offline.
// checkpoint() saves everything it needs to resume at the safe height after a restart (see restore()).
import { createHash } from 'node:crypto';
import { apply, dropped, forget, type Alert, type State, type Tx, type Watch } from './engine.ts';

const FRESH_CACHE_MAX = 50_000; // addresses known to have history; a busy wallet pays thousands of new ones a day
import { parseRaw, type Parsed } from './txparse.ts';
import { decode, encode } from './checkpoint.ts';

export interface Chain {
  getTransaction(txid: string): Promise<string>;                  // raw hex
  hasHistoryBefore(address: string, height: number): Promise<boolean>; // any mined transaction touching it below `height`
}
export interface Utxo { txid: string; index: number; address: string; value: bigint }
export interface Counts { mempoolTxs: number; blockTxs: number; watchedSpends: number; deposits: number; freshLookups: number }
/** offHash: times this server reported a block that differs from the one the others confirmed at that height. */
export interface HostHealth { height: number; errors: number; offHash: number }
/** safeHeight: every block up to it is confirmed and handled; a restart resumes from the block after it. */
export interface Health { confirmedHeight: number; safeHeight: number; disagreements: number; reorgs?: number; counts: Counts; hosts: Record<string, HostHealth> } // reorgs: confirmed blocks later replaced
export interface WatcherOptions {
  engine: State; chain: Chain; utxos: Utxo[]; agree: number; emit(a: Alert): void; parse?: (hex: string) => Parsed;
  /** The last height already handled before this run (the live tip at start); unset: the first confirmed block - 1. */
  startHeight?: number;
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
  private queue: Promise<unknown> = Promise.resolve();
  private h: Health = { confirmedHeight: 0, safeHeight: 0, disagreements: 0, reorgs: 0, counts: { mempoolTxs: 0, blockTxs: 0, watchedSpends: 0, deposits: 0, freshLookups: 0 }, hosts: {} };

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
        engine: { clusters: e.clusters, seen: e.seen, alias: e.alias }, index: this.index,
        spentBy: new Map([...this.spentBy].filter(([txid]) => this.mempool.has(txid))), built: this.built, mempool: new Map(mempool),
        freshCache: this.freshCache, blocks: this.blocks, health: this.h });
    });
  }

  /** Resumes from checkpoint() text. `o.engine` must be built from the same rules and watch list, else CheckpointMismatch
   * (start fresh instead: a changed list means the saved balances and incidents are for different addresses). */
  static restore(text: string, o: WatcherOptions): Watcher {
    const s = decode(text) as {
      v: number; configHash: string; watchHash: string; safe: number | null; engine: Pick<State, 'clusters' | 'seen'> & Partial<Pick<State, 'alias'>>;
      index: Watcher['index']; spentBy: Watcher['spentBy']; built: Watcher['built']; mempool: Watcher['mempool'];
      freshCache: Watcher['freshCache']; blocks: Watcher['blocks']; health: Health;
    };
    if (s.v !== 1) throw new CheckpointMismatch(`checkpoint version ${s.v}`);
    if (s.configHash !== o.engine.configHash) throw new CheckpointMismatch('the rule settings changed since the checkpoint');
    if (s.watchHash !== watchHash(o.engine.watch)) throw new CheckpointMismatch('the watch list changed since the checkpoint');
    Object.assign(o.engine, s.engine);
    const w = new Watcher({ ...o, utxos: [], startHeight: undefined });
    Object.assign(w, { index: s.index, spentBy: s.spentBy, built: s.built, mempool: s.mempool, freshCache: s.freshCache,
      blocks: s.blocks, safe: s.safe, h: s.health });
    return w;
  }
  health(): Health { return structuredClone(this.h); }
  /** How much the watcher is holding in memory (logged, and checked by the tests). */
  sizes() { return { built: this.built.size, seen: this.o.engine.seen.size, freshCache: this.freshCache.size, index: this.index.size }; }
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
      for (const txid of txids.slice(1)) { // the first transaction is the coinbase
        const hex = this.mempool.get(txid)?.hex ?? (await this.o.chain.getTransaction(txid));
        if (!this.mempool.has(txid) && !this.built.has(txid)) this.h.counts.blockTxs++;
        await this.process(this.parse(hex), 'block', height);
        this.mempool.delete(txid);
      }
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
        for (const a of dropped(this.o.engine, txid)) this.o.emit(a);
      }
      // Forget transactions settled more than two days below the safe height: a reorg that deep does not happen, and
      // without this the checkpoint grows by every busy wallet's sends, forever.
      const keepFrom = this.safe - 2 * this.o.engine.config.incidentBlocks;
      for (const [txid, t] of this.built) if (t.height < keepFrom && !this.mempool.has(txid)) { this.built.delete(txid); forget(this.o.engine, txid); }
      // Keep every block above the safe height (a stuck height must not lose the confirmed blocks after it).
      for (const old of [...this.blocks.keys()]) if (old < Math.min(this.safe ?? height, height - 200)) this.blocks.delete(old);
    });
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
    if (prior) { for (const a of apply(e, { ...prior, seen, height })) this.o.emit(a); return; }

    const resolved = p.inputs.map((i) => ({ k: key(i.prevTxid, i.prevIndex), v: this.index.get(key(i.prevTxid, i.prevIndex)) }))
      .filter((x): x is { k: string; v: { address: string; value: bigint } } => !!x.v);
    const watchedOut = p.outputs.filter((o) => o.address && e.watch.has(o.address));
    const deshield = p.shieldedOut >= e.config.deshieldFloor;
    if (!resolved.length && !deshield && !watchedOut.length) return;
    if (resolved.length) this.h.counts.watchedSpends++; else if (watchedOut.length) this.h.counts.deposits++;

    const inputs: Tx['inputs'] = resolved.map((r) => ({ address: r.v.address, value: r.v.value }));
    // Look-alike dust needs the sender: resolve the first input's address from its previous transaction.
    if (!resolved.length && watchedOut.some((o) => o.value <= e.config.dustMax) && p.inputs.length) {
      const prev = this.parse(await this.o.chain.getTransaction(p.inputs[0].prevTxid)).outputs[p.inputs[0].prevIndex];
      if (prev?.address) inputs.push({ address: prev.address, value: prev.value });
    }
    const needFresh = resolved.length > 0 || deshield;
    const outputs: Tx['outputs'] = [];
    for (const o of p.outputs) {
      const watched = !!o.address && e.watch.has(o.address);
      const isFresh = needFresh && !watched && !!o.address && (o.pq ? true : await this.fresh(o.address, height));
      outputs.push({ address: o.address, pool: o.pq ? 'pq' : 'transparent', value: o.value, fresh: isFresh });
    }
    if (p.shieldedIn > 0n) outputs.push({ address: null, pool: 'ironwood', value: p.shieldedIn, fresh: false }); // since NU8 new shielding goes to Ironwood (ZIP 219)
    const tx: Tx = { txid: p.txid, height, seen, inputs, outputs, shieldedOut: p.shieldedOut };
    this.built.set(p.txid, tx);

    this.spentBy.set(p.txid, resolved.map((r) => [r.k, r.v]));
    for (const r of resolved) this.index.delete(r.k);
    for (const a of apply(e, tx)) this.o.emit(a);
    for (const o of p.outputs) if (o.address && e.watch.has(o.address)) this.index.set(key(p.txid, o.index), { address: o.address, value: o.value });
  }
}
