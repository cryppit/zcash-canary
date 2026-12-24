// One canary run: read every block since the last run (and a few before it, for reorgs) through a lightwalletd server,
// fetch each transaction with PQ inputs and the coins it spends, check every Bonsai signature against the two ZIP 274
// signer rules, then sweep the mempool against everything seen so far. Read-only and keyless.
//
// The public status says whether any key broke a rule and how many, never which: a flagged key is reported privately
// to its wallet first (the repo's SECURITY.md), and the state with the details is kept apart from the status.
import { fromHex, toHex } from '../oracle/src/bytes.ts';
import { parseV7, txidV7 } from '../oracle/src/v7.ts';
import type { CompactBlockPq } from './lightwalletd.ts';
import { addSignatures, emptyState, flagged, summarize, type CanaryState } from './keystate.ts';
import { hasPqInputs, signaturesFromTxs, spentTxids, type RawTx } from './signatures.ts';

export const NU8_ACTIVATION = 3_685_000; // Mainnet: no PQ coin exists before NU8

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
export interface Saved { scannedTo: number; tip: number; pqTxs: number; keys: CanaryState }
export interface RunResult { status: Status; saved: Saved }

const txidOf = (hex: string) => toHex(txidV7(parseV7(fromHex(hex))).digest.slice().reverse());

export async function runOnce(prev: Saved | null, src: Source, opts: { start?: number; now: string; reorgDepth?: number; chunk?: number }): Promise<RunResult> {
  const start = opts.start ?? NU8_ACTIVATION, reorgDepth = opts.reorgDepth ?? 20, chunk = opts.chunk ?? 2_000;
  let state: CanaryState = prev ? prev.keys : emptyState();
  let pqTxCount = prev?.pqTxs ?? 0;
  let scannedTo = prev ? prev.scannedTo : start - 1;
  const errors: string[] = [], unchecked: string[] = [];
  let tip = prev?.tip ?? 0, scannedThisRun = 0;
  const raw = new Map<string, string>();
  const fetchTx = async (txid: string) => { if (!raw.has(txid)) raw.set(txid, await src.transaction(txid)); return raw.get(txid)!; };
  const seenTx = new Set(state.seen.map((id) => id.split(':')[0]));

  try {
    tip = await src.latestHeight();
    if (prev && tip < prev.scannedTo) throw new Error(`${src.name} is at block ${tip}, behind the ${prev.scannedTo} already scanned`);
    for (let s = Math.max(start, scannedTo - reorgDepth + 1); s <= tip; s += chunk) {
      const e = Math.min(tip, s + chunk - 1);
      const blocks = await src.blockRangePq(s, e);
      const got = new Set(blocks.map((b) => b.height));
      const missing: number[] = [];
      for (let h = s; h <= e && missing.length < 5; h++) if (!got.has(h)) missing.push(h);
      if (missing.length || blocks.length !== e - s + 1) throw new Error(`${src.name} returned ${blocks.length} of blocks ${s}-${e}; missing ${missing.join(', ') || 'none (duplicates)'}`);
      const txs: RawTx[] = [];
      for (const b of blocks) for (const t of b.txs) if (t.pqVin.length > 0) txs.push({ txid: t.txid, hex: await fetchTx(t.txid) });
      for (const t of txs) for (const id of spentTxids(t.hex)) await fetchTx(id);
      const found = signaturesFromTxs(txs, raw);
      if (found.unchecked.length) throw new Error(`${found.unchecked.length} PQ transaction(s) in blocks ${s}-${e} could not be checked: spent coins missing`);
      const r = addSignatures(state, found.records);
      state = r.state;
      for (const t of txs) if (!seenTx.has(t.txid)) { seenTx.add(t.txid); pqTxCount++; }
      scannedThisRun += Math.max(0, e - Math.max(s, scannedTo + 1) + 1);
      scannedTo = Math.max(scannedTo, e);
    }
  } catch (e) { errors.push((e as Error).message); }

  // Mempool: checked against everything seen, never stored (the block scan stores it once it is mined).
  const mempool = { checked: false, txs: 0, pqTxs: 0, signatures: 0 };
  let withMempool = state;
  try {
    const m = await src.mempool();
    mempool.checked = true; mempool.txs = m.txs.length;
    const pq: RawTx[] = [];
    for (const hex of m.txs) {
      if (!hasPqInputs(hex)) continue;
      try { pq.push({ txid: txidOf(hex), hex }); } catch { unchecked.push('a mempool transaction with PQ inputs whose txid could not be computed'); }
    }
    mempool.pqTxs = pq.length;
    for (const t of pq) raw.set(t.txid, t.hex);
    for (const t of pq) for (const id of spentTxids(t.hex)) { try { await fetchTx(id); } catch { /* reported below as unchecked */ } }
    const found = signaturesFromTxs(pq.filter((t) => !seenTx.has(t.txid)), raw);
    for (const u of found.unchecked) unchecked.push(`a mempool transaction spending ${u.missing.length} transaction(s) the server could not return`);
    mempool.signatures = found.records.length;
    withMempool = addSignatures(state, found.records).state;
  } catch (e) { errors.push(`mempool: ${(e as Error).message}`); }

  const f = flagged(withMempool);
  const keys = summarize(state);
  const status: Status = {
    version: 1, network: 'main', checkedAt: opts.now, server: src.name,
    verdict: f.length > 0 ? 'flagged' : errors.length > 0 ? 'error' : 'clean',
    start, scannedTo, tip,
    blocks: { scannedThisRun, pqTxs: pqTxCount, signatures: keys.reduce((a, k) => a + k.signatures, 0), keys: keys.length },
    mempool,
    flagged: { keys: f.length, nonCanonical: f.filter((k) => k.nonCanonical > 0).length, signedTwice: f.filter((k) => k.signedTwice.length > 0).length },
    unchecked, errors,
  };
  return { status, saved: { scannedTo, tip, pqTxs: pqTxCount, keys: state } };
}
