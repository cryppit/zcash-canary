// One canary run: read every block since the last run (and a few before it, for reorgs) through a lightwalletd server,
// fetch each transaction with PQ inputs and the coins it spends, check every Bonsai signature against the two ZIP 274
// signer rules, then sweep the mempool against everything seen so far. Read-only and keyless.
//
// The public status says whether any key broke a rule and how many, never which: a flagged key is reported privately
// to its wallet first (SECURITY.md). Everything that could identify one (keys, txids, the mempool transactions seen)
// is in `saved`, which is never published, and every message that goes into the status is scrubbed of long hex.
import { addSignatures, emptyState, flagged, summarize, type CanaryState } from './keystate.ts';
import type { CompactBlockPq } from './lightwalletd.ts';
import { hasPqInputs, signaturesFromTxs, spentTxids, txidOf, type RawTx } from './signatures.ts';

export const NU8_ACTIVATION = 3_685_000; // Mainnet: no PQ coin exists before NU8
const MEMPOOL_KEEP = 200;

export interface Source {
  name: string;
  latestHeight(): Promise<number>;
  blockRangePq(start: number, end: number): Promise<CompactBlockPq[]>;
  transaction(txid: string): Promise<string>; // raw hex
  mempool(): Promise<{ txs: string[]; cut: boolean }>;
}
export interface Status {
  version: 1;
  network: 'main';
  checkedAt: string;
  server: string;
  verdict: 'clean' | 'flagged' | 'error';
  failingSince: string | null; // first run of the current streak of errors
  start: number;
  scannedTo: number;
  tip: number;
  blocks: { scannedThisRun: number; pqTxs: number; signatures: number; keys: number };
  mempool: { checked: boolean; txs: number; pqTxs: number; signatures: number };
  flagged: { keys: number; nonCanonical: number; signedTwice: number };
  unchecked: string[];
  errors: string[];
}
/** Kept between runs but never published: it holds what makes a flagged key identifiable. */
export interface Saved {
  scannedTo: number; tip: number; pqTxs: number; keys: CanaryState;
  failingSince?: string | null;
  mempool: Array<{ txid: string; hex: string; seenAt: string }>; // recent mempool PQ transactions, for reproducing a finding
}
export interface RunResult { status: Status; saved: Saved }
export interface RunOptions {
  start?: number; now: string; reorgDepth?: number; chunk?: number;
  onCheckpoint?: (s: Saved) => void; // after every chunk, so a run cut off keeps its progress
  deadline?: number; // epoch ms: no new chunk starts after it
}

/** Long hex (txids, keys, hashes) never goes into the public status. */
export const scrub = (m: string) => m.replace(/[0-9a-fA-F]{40,}/g, '<redacted>');

export async function runOnce(prev: Saved | null, src: Source, opts: RunOptions): Promise<RunResult> {
  const start = opts.start ?? NU8_ACTIVATION, reorgDepth = opts.reorgDepth ?? 20, chunk = opts.chunk ?? 2_000;
  let state: CanaryState = prev ? prev.keys : emptyState();
  let pqTxCount = prev?.pqTxs ?? 0;
  let scannedTo = prev ? prev.scannedTo : start - 1;
  const errors: string[] = [], unchecked: string[] = [];
  let tip = prev?.tip ?? 0, scannedThisRun = 0;
  const raw = new Map<string, string>();
  const fetchTx = async (txid: string) => {
    if (!raw.has(txid)) {
      const hex = await src.transaction(txid);
      let got: string;
      try { got = txidOf(hex); } catch (e) { throw new Error(`${src.name} returned a transaction that could not be read: ${(e as Error).message}`); }
      if (got !== txid) throw new Error(`${src.name} returned a transaction whose txid did not match the one requested`);
      raw.set(txid, hex);
    }
    return raw.get(txid)!;
  };
  const seenTx = new Set(state.seen.map((id) => id.split(':')[0]));
  let mempoolKept = prev?.mempool ?? [];
  const snapshot = (): Saved => ({ scannedTo, tip, pqTxs: pqTxCount, keys: state, failingSince: prev?.failingSince ?? null, mempool: mempoolKept });

  try {
    tip = await src.latestHeight();
    if (prev && tip < prev.scannedTo) throw new Error(`${src.name} is at block ${tip}, behind the ${prev.scannedTo} already scanned`);
    for (let s = Math.max(start, scannedTo - reorgDepth + 1); s <= tip; s += chunk) {
      if (opts.deadline !== undefined && Date.now() > opts.deadline) throw new Error(`stopped at block ${scannedTo} of ${tip} to stay inside the time limit; the next run continues from there`);
      const e = Math.min(tip, s + chunk - 1);
      const blocks = await src.blockRangePq(s, e);
      const got = new Set(blocks.map((b) => b.height));
      const missing: number[] = [];
      for (let h = s; h <= e && missing.length < 5; h++) if (!got.has(h)) missing.push(h);
      if (missing.length || blocks.length !== e - s + 1) throw new Error(`${src.name} returned ${blocks.length} of blocks ${s}-${e}; missing ${missing.join(', ') || 'none (duplicates)'}`);
      const txs: RawTx[] = [];
      for (const b of blocks) for (const t of b.txs) if (t.pqVin.length > 0) {
        const hex = await fetchTx(t.txid);
        if (!hasPqInputs(hex)) throw new Error(`block ${b.height}: the compact block lists PQ inputs for a transaction whose full form has none`);
        txs.push({ txid: t.txid, hex });
      }
      for (const t of txs) for (const id of spentTxids(t.hex)) await fetchTx(id);
      const found = signaturesFromTxs(txs, raw);
      if (found.unchecked.length) throw new Error(`${found.unchecked.length} PQ transaction(s) in blocks ${s}-${e} could not be checked: spent coins missing`);
      if (found.problems.length) throw new Error(`blocks ${s}-${e}: ${found.problems.length} PQ transaction(s) where the oracle and the chain disagree (${found.problems.map((p) => p.reason).join('; ')})`);
      state = addSignatures(state, found.records).state;
      for (const t of txs) if (!seenTx.has(t.txid)) { seenTx.add(t.txid); pqTxCount++; }
      scannedThisRun += Math.max(0, e - Math.max(s, scannedTo + 1) + 1);
      scannedTo = Math.max(scannedTo, e);
      opts.onCheckpoint?.(snapshot());
    }
  } catch (e) { errors.push(scrub((e as Error).message)); }

  // Mempool: checked against everything seen, never stored as checked signatures (the block scan does that once
  // mined), but the raw transactions are kept privately so a mempool-only finding can be reproduced.
  const mempool = { checked: false, txs: 0, pqTxs: 0, signatures: 0 };
  let withMempool = state;
  try {
    const m = await src.mempool();
    mempool.checked = true; mempool.txs = m.txs.length;
    const pq: RawTx[] = [];
    for (const hex of m.txs) {
      if (!hasPqInputs(hex)) continue;
      try { pq.push({ txid: txidOf(hex), hex }); } catch { unchecked.push('a mempool transaction with PQ inputs that could not be read'); }
    }
    mempool.pqTxs = pq.length;
    for (const t of pq) raw.set(t.txid, t.hex);
    for (const t of pq) for (const id of spentTxids(t.hex)) { if (!raw.has(id)) { try { await fetchTx(id); } catch { /* reported below as unchecked */ } } }
    const found = signaturesFromTxs(pq, raw);
    for (const u of found.unchecked) unchecked.push(`a mempool transaction spending ${u.missing.length} transaction(s) the server could not return`);
    for (const p of found.problems) unchecked.push(`a mempool transaction the oracle could not check: ${p.reason}`);
    const r = addSignatures(state, found.records);
    mempool.signatures = r.added;
    withMempool = r.state;
    const known = new Set(mempoolKept.map((k) => k.txid));
    mempoolKept = [...mempoolKept.filter((k) => !seenTx.has(k.txid)), ...pq.filter((t) => !known.has(t.txid) && !seenTx.has(t.txid)).map((t) => ({ txid: t.txid, hex: t.hex, seenAt: opts.now }))].slice(-MEMPOOL_KEEP);
  } catch (e) { errors.push(scrub(`mempool: ${(e as Error).message}`)); }

  const f = flagged(withMempool);
  const keys = summarize(state);
  const failingSince = errors.length > 0 ? (prev?.failingSince ?? opts.now) : null;
  const status: Status = {
    version: 1, network: 'main', checkedAt: opts.now, server: src.name,
    verdict: f.length > 0 ? 'flagged' : errors.length > 0 ? 'error' : 'clean',
    failingSince,
    start, scannedTo, tip,
    blocks: { scannedThisRun, pqTxs: pqTxCount, signatures: keys.reduce((a, k) => a + k.signatures, 0), keys: keys.length },
    mempool,
    flagged: { keys: f.length, nonCanonical: f.filter((k) => k.nonCanonical > 0).length, signedTwice: f.filter((k) => k.signedTwice.length > 0).length },
    unchecked: unchecked.map(scrub), errors,
  };
  return { status, saved: { ...snapshot(), failingSince } };
}
