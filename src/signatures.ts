// Every Bonsai (ZIP 274) signature in a set of raw transactions, exactly as the consensus check sees it: the oracle's
// checkTransparentSignaturesV7 runs over each v7 transaction with PQ inputs and records each signature through its
// verify hook (the same steps as oracle/tools/bonsai-health.ts's signaturesFromFixture, over transactions in memory).
//
// Nothing is skipped quietly. A mined transaction is valid by consensus, so if the oracle reports a violation, leaves
// something unchecked, or a PQ input yields no signature, that is a disagreement with the chain: it comes back in
// `problems`, and the caller must not count the block as checked.
import { createHash } from 'node:crypto';
import { fromHex, toHex, Reader } from '../oracle/src/bytes.ts';
import { bonsaiVerify } from '../oracle/src/bonsai.ts';
import type { SignatureRecord } from '../oracle/src/bonsai-health.ts';
import { checkTransparentSignaturesV7 } from '../oracle/src/transparent.ts';
import { parseTx } from '../oracle/src/tx.ts';
import { txidTree } from '../oracle/src/zip244.ts';
import { parseV7, txidV7, type SpentCoins } from '../oracle/src/v7.ts';

export const CONTEXT_T = new TextEncoder().encode('ZcashT');

export interface RawTx { txid: string; hex: string }
/** One Bonsai signature and where it came from: `index` is its position among the transaction's Bonsai checks. */
export interface FoundSignature { txid: string; index: number; record: SignatureRecord }
export interface Unchecked { txid: string; missing: string[] }
export interface Problem { txid: string; reason: string }

export const isV7 = (hex: string) => hex.startsWith('07000080');
const version = (hex: string) => fromHex(hex.slice(0, 8)).reduce((a, b, i) => a + b * 2 ** (8 * i), 0) & 0x7fffffff;
const display = (d: Uint8Array) => toHex(d.slice().reverse());
const le32 = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true);
const le64 = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, 8).getBigInt64(0, true);
const sha256d = (b: Uint8Array) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest();

/**
 * Stable id of a signature: txid, its position among the transaction's Bonsai checks, the public key, and a hash of the
 * signature bytes (a v7 txid does not commit to signatures, so a re-signed variant of a transaction is a new signature).
 */
export const signatureId = (s: FoundSignature) =>
  `${s.txid}:${s.index}:${toHex(s.record.publicKey)}:${createHash('sha256').update(s.record.signature).digest('hex').slice(0, 32)}`;

/** The txid as explorers show it: ZIP 244/248 digests for v5, v6 and v7; double SHA-256 for v1-v4. */
export function txidOf(hex: string): string {
  const v = version(hex), b = fromHex(hex);
  if (v === 7) return display(txidV7(parseV7(b)).digest);
  if (v === 5 || v === 6) return display(txidTree(parseTx(b)).digest);
  if (v >= 1 && v <= 4) return display(sha256d(b));
  throw new Error(`unsupported transaction version ${v}`);
}

/** The outputs a transaction creates, of any version: legacy outputs (value, script without its length) and v7 PQ outputs. */
export function transparentOutputs(hex: string): { legacy: Array<{ value: Uint8Array; script: Uint8Array }>; pq: SpentCoins['pq'] } {
  const v = version(hex), b = fromHex(hex);
  const strip = (s: Uint8Array) => { const r = new Reader(s); return r.bytes(r.compactSize()); };
  if (v === 7) {
    const t = parseV7(b).transparent;
    return { legacy: (t?.outputs ?? []).map((o) => ({ value: o.value, script: strip(o.scriptPubKey) })), pq: t?.pqOutputs ?? [] };
  }
  if (v === 5 || v === 6) return { legacy: parseTx(b).vout.map((o) => ({ value: o.value, script: strip(o.scriptPubKey) })), pq: [] };
  if (v < 1 || v > 4) throw new Error(`unsupported transaction version ${v}`);
  // v1-v4: header, [version group id from v3], inputs, outputs; everything after the outputs is not needed here.
  const r = new Reader(b);
  const overwintered = (b[3] & 0x80) !== 0;
  r.bytes(4); if (overwintered) r.bytes(4);
  const nIn = r.compactSize();
  for (let i = 0; i < nIn; i++) { r.bytes(36); r.bytes(r.compactSize()); r.bytes(4); }
  const nOut = r.compactSize();
  const legacy = [];
  for (let i = 0; i < nOut; i++) { const value = r.bytes(8); legacy.push({ value, script: r.bytes(r.compactSize()) }); }
  return { legacy, pq: [] };
}

/** The txids of the coins a v7 transaction spends (legacy and PQ inputs), so a caller can fetch them first. */
export function spentTxids(hex: string): string[] {
  const t = parseV7(fromHex(hex)).transparent;
  if (!t) return [];
  return [...new Set([...t.inputs, ...t.pqInputs].map((i) => display(i.prevout.subarray(0, 32))))];
}

/** Whether a raw transaction is v7 with at least one PQ input. */
export function hasPqInputs(hex: string): boolean {
  return isV7(hex) && (parseV7(fromHex(hex)).transparent?.pqInputs.length ?? 0) > 0;
}

/**
 * Bonsai signatures of every v7 transaction with PQ inputs in `txs`. `raw` maps txid -> raw hex for the transactions
 * whose outputs are spent (it may include `txs` themselves). `unchecked`: spent coins not available. `problems`: the
 * oracle disagrees with the transaction (see the header).
 */
export function signaturesFromTxs(txs: RawTx[], raw: Map<string, string>): { records: FoundSignature[]; unchecked: Unchecked[]; problems: Problem[] } {
  const outputs = new Map<string, ReturnType<typeof transparentOutputs>>();
  const outputsOf = (txid: string) => {
    if (!outputs.has(txid)) { const hex = raw.get(txid); if (hex === undefined) return undefined; outputs.set(txid, transparentOutputs(hex)); }
    return outputs.get(txid);
  };
  const records: FoundSignature[] = [], unchecked: Unchecked[] = [], problems: Problem[] = [];
  for (const x of txs) {
    if (!isV7(x.hex)) continue;
    const tx = parseV7(fromHex(x.hex));
    const t = tx.transparent;
    if (!t || t.pqInputs.length === 0) continue;
    const coin = (prevout: Uint8Array) => ({ txid: display(prevout.subarray(0, 32)), idx: le32(prevout.subarray(32)) });
    let missing: string[];
    try { missing = [...new Set([...t.inputs, ...t.pqInputs].map((i) => coin(i.prevout).txid).filter((id) => !outputsOf(id)))]; }
    catch (e) { problems.push({ txid: x.txid, reason: `a spent transaction could not be read: ${(e as Error).message}` }); continue; }
    if (missing.length > 0) { unchecked.push({ txid: x.txid, missing }); continue; }
    let spent: SpentCoins;
    try {
      spent = {
        legacy: t.inputs.map((i) => {
          const { txid, idx } = coin(i.prevout); const o = outputsOf(txid)!.legacy[idx];
          if (!o) throw new Error(`legacy input spends output ${idx}, which its transaction doesn't have`);
          return { value: le64(o.value), scriptPubKey: o.script };
        }),
        pq: t.pqInputs.map((i) => {
          const { txid, idx } = coin(i.prevout); const src = outputsOf(txid)!; const o = src.pq[idx - src.legacy.length];
          if (!o) throw new Error(`PQ input spends output ${idx}, which is not a PQ output of its transaction`);
          return { ...o };
        }),
      };
    } catch (e) { problems.push({ txid: x.txid, reason: (e as Error).message }); continue; }
    let index = 0;
    const before = records.length;
    let report;
    try {
      report = checkTransparentSignaturesV7(tx, spent, {
        pqVerify: (signature, publicKey, message) => {
          records.push({ txid: x.txid, index: index++, record: { publicKey, message, context: CONTEXT_T, signature } });
          return bonsaiVerify(publicKey, message, CONTEXT_T, signature);
        },
      });
    } catch (e) { problems.push({ txid: x.txid, reason: `the check threw: ${(e as Error).message}` }); continue; }
    if (report.violations.length > 0) problems.push({ txid: x.txid, reason: `the oracle finds a violation in a mined transaction: ${report.violations.map((v) => v.rule).join(', ')}` });
    else if (report.unchecked.length > 0) problems.push({ txid: x.txid, reason: `the oracle could not check everything: ${report.unchecked.length} item(s)` });
    else if (records.length - before < t.pqInputs.length) problems.push({ txid: x.txid, reason: `${t.pqInputs.length} PQ inputs but ${records.length - before} Bonsai signatures checked` });
  }
  return { records, unchecked, problems };
}
