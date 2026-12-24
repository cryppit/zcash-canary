// Every Bonsai (ZIP 274) signature in a set of raw transactions, exactly as the consensus check sees it: the oracle's
// checkTransparentSignaturesV7 runs over each v7 transaction with PQ inputs and records each signature through its
// verify hook. The same steps as oracle/tools/bonsai-health.ts's signaturesFromFixture, over transactions in memory, and
// a transaction whose spent coins aren't available is reported unchecked instead of being skipped.
import { fromHex, toHex } from '../oracle/src/bytes.ts';
import { bonsaiVerify } from '../oracle/src/bonsai.ts';
import type { SignatureRecord } from '../oracle/src/bonsai-health.ts';
import { checkTransparentSignaturesV7 } from '../oracle/src/transparent.ts';
import { parseTx } from '../oracle/src/tx.ts';
import { parseV7, type SpentCoins } from '../oracle/src/v7.ts';

export const CONTEXT_T = new TextEncoder().encode('ZcashT');

export interface RawTx { txid: string; hex: string }
/** One Bonsai signature and where it came from: `index` is its position among the transaction's Bonsai checks. */
export interface FoundSignature { txid: string; index: number; record: SignatureRecord }
export interface Unchecked { txid: string; missing: string[] }

export const isV7 = (hex: string) => hex.startsWith('07000080');
/** Stable id of a signature: txid, its position among the transaction's Bonsai checks, and the public key. */
export const signatureId = (s: FoundSignature) => `${s.txid}:${s.index}:${toHex(s.record.publicKey)}`;

const display = (d: Uint8Array) => toHex(d.slice().reverse());
const le32 = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true);
const le64 = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, 8).getBigInt64(0, true);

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
 * whose outputs are spent (it may include `txs` themselves).
 */
export function signaturesFromTxs(txs: RawTx[], raw: Map<string, string>): { records: FoundSignature[]; unchecked: Unchecked[] } {
  const outputs = new Map<string, { legacy: Array<{ value: Uint8Array; scriptPubKey: Uint8Array }>; pq: SpentCoins['pq'] }>();
  const outputsOf = (txid: string) => {
    if (!outputs.has(txid)) {
      const hex = raw.get(txid);
      if (hex === undefined) return undefined;
      if (isV7(hex)) {
        const t = parseV7(fromHex(hex)).transparent;
        outputs.set(txid, { legacy: t?.outputs ?? [], pq: t?.pqOutputs ?? [] });
      } else outputs.set(txid, { legacy: parseTx(fromHex(hex)).vout, pq: [] });
    }
    return outputs.get(txid);
  };
  const records: FoundSignature[] = [];
  const unchecked: Unchecked[] = [];
  for (const x of txs) {
    if (!isV7(x.hex)) continue;
    const tx = parseV7(fromHex(x.hex));
    const t = tx.transparent;
    if (!t || t.pqInputs.length === 0) continue;
    const coin = (prevout: Uint8Array) => ({ txid: display(prevout.subarray(0, 32)), idx: le32(prevout.subarray(32)) });
    const missing = [...new Set([...t.inputs, ...t.pqInputs].map((i) => coin(i.prevout).txid).filter((id) => !outputsOf(id)))];
    if (missing.length > 0) { unchecked.push({ txid: x.txid, missing }); continue; }
    const spent: SpentCoins = {
      legacy: t.inputs.map((i) => { const { txid, idx } = coin(i.prevout); const o = outputsOf(txid)!.legacy[idx]; return { value: le64(o.value), scriptPubKey: o.scriptPubKey.subarray(1) }; }),
      pq: t.pqInputs.map((i) => { const { txid, idx } = coin(i.prevout); const src = outputsOf(txid)!; return { ...src.pq[idx - src.legacy.length] }; }),
    };
    let index = 0;
    checkTransparentSignaturesV7(tx, spent, {
      pqVerify: (signature, publicKey, message) => {
        records.push({ txid: x.txid, index: index++, record: { publicKey, message, context: CONTEXT_T, signature } });
        return bonsaiVerify(publicKey, message, CONTEXT_T, signature);
      },
    });
  }
  return { records, unchecked };
}
