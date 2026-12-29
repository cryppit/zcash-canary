// Step 3: a raw Zcash transaction (v1-v7) -> what the watcher needs: spent outpoints, outputs with Mainnet addresses
// and values, and value entering / leaving the shielded pools. Built on the digest oracle's parsers (zcash-canary/oracle).
// v5/v6 value balances and v7 value pool deltas both count value moving INTO the transparent value pool as positive
// (ZIP 225 valueBalance; ZIP 248 ValuePoolDelta: "the net change to the transparent transaction value pool").
import { createHash } from 'node:crypto';
import { fromHex, toHex, Reader } from '../../oracle/src/bytes.ts';
import { parseTx } from '../../oracle/src/tx.ts';
import { parseV7 } from '../../oracle/src/v7.ts';
import { txidOf } from '../../src/signatures.ts';

export interface PInput { prevTxid: string; prevIndex: number; pq: boolean }
export interface POutput { index: number; pq: boolean; value: bigint; script: string | null; address: string | null }
export interface Parsed {
  txid: string; version: number; expiryHeight: number;
  inputs: PInput[]; outputs: POutput[];
  shieldedOut: bigint; // value leaving the shielded pools (Sapling, Orchard, Ironwood) in this transaction
  shieldedIn: bigint;  // value entering them
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const sha256d = (b: Uint8Array) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest();
const P2PKH_LEAD = [0x1c, 0xb8], P2SH_LEAD = [0x1c, 0xbd]; // Mainnet t1 / t3

function b58check(payload: Uint8Array): string {
  const data = Buffer.concat([payload, sha256d(payload).subarray(0, 4)]);
  let n = BigInt('0x' + (data.toString('hex') || '0')), s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of data) { if (b !== 0) break; s = '1' + s; }
  return s;
}
function b58checkDecode(s: string): Uint8Array {
  let n = 0n;
  for (const ch of s) { const i = B58.indexOf(ch); if (i < 0) throw new Error(`not Base58: ${ch}`); n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex;
  const lead = s.match(/^1*/)![0].length;
  const data = Buffer.concat([Buffer.alloc(lead), Buffer.from(hex, 'hex')]);
  const body = data.subarray(0, -4);
  if (!sha256d(body).subarray(0, 4).equals(data.subarray(-4))) throw new Error('bad Base58Check checksum');
  return body;
}

/** A Mainnet t1 (P2PKH) or t3 (P2SH) address for a standard script, else null. */
export function scriptToAddress(scriptHex: string): string | null {
  const s = fromHex(scriptHex);
  if (s.length === 25 && s[0] === 0x76 && s[1] === 0xa9 && s[2] === 0x14 && s[23] === 0x88 && s[24] === 0xac) return b58check(Uint8Array.from([...P2PKH_LEAD, ...s.subarray(3, 23)]));
  if (s.length === 23 && s[0] === 0xa9 && s[1] === 0x14 && s[22] === 0x87) return b58check(Uint8Array.from([...P2SH_LEAD, ...s.subarray(2, 22)]));
  return null;
}
export function addressToScript(addr: string): string {
  const b = b58checkDecode(addr);
  if (b.length !== 22) throw new Error('not a transparent address');
  const h = toHex(b.subarray(2));
  if (b[0] === P2PKH_LEAD[0] && b[1] === P2PKH_LEAD[1]) return `76a914${h}88ac`;
  if (b[0] === P2SH_LEAD[0] && b[1] === P2SH_LEAD[1]) return `a914${h}87`;
  throw new Error('not a Mainnet t1 / t3 address');
}

const i64 = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, 8).getBigInt64(0, true);
const u32 = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true);
const strip = (s: Uint8Array) => { const r = new Reader(s); return r.bytes(r.compactSize()); };
const outpoint = (p: Uint8Array, pq: boolean): PInput => ({ prevTxid: toHex(p.slice(0, 32).reverse()), prevIndex: u32(p.subarray(32, 36)), pq });
const flows = (balances: bigint[]) => ({
  shieldedOut: balances.filter((v) => v > 0n).reduce((a, b) => a + b, 0n),
  shieldedIn: -balances.filter((v) => v < 0n).reduce((a, b) => a + b, 0n),
});
const legacyOut = (outs: Array<{ value: Uint8Array; scriptPubKey: Uint8Array }>): POutput[] => outs.map((o, index) => {
  const script = toHex(strip(o.scriptPubKey));
  return { index, pq: false, value: i64(o.value), script, address: scriptToAddress(script) };
});

export function parseRaw(hex: string): Parsed {
  const b = fromHex(hex);
  const txid = txidOf(hex);
  const version = u32(b.subarray(0, 4)) & 0x7fffffff;
  if (version === 7) {
    const tx = parseV7(b);
    const t = tx.transparent;
    const legacy = legacyOut(t?.outputs ?? []);
    const pq: POutput[] = (t?.pqOutputs ?? []).map((o, i) => ({ index: legacy.length + i, pq: true, value: o.value, script: null, address: `pq:${toHex(o.commitment)}` }));
    const deltas = [2, 3, 4].map((ty) => tx.valuePoolDeltas.find((d) => d.bundleType === ty)?.value ?? 0n);
    return { txid, version, expiryHeight: tx.expiryHeight, inputs: [...(t?.inputs ?? []).map((i) => outpoint(i.prevout, false)), ...(t?.pqInputs ?? []).map((i) => outpoint(i.prevout, true))],
      outputs: [...legacy, ...pq], ...flows(deltas) };
  }
  if (version === 5 || version === 6) {
    const tx = parseTx(b);
    const vb = [tx.sapling?.valueBalance, tx.orchard?.valueBalance, tx.ironwood?.valueBalance].map((v) => (v ? i64(v) : 0n));
    return { txid, version, expiryHeight: u32(tx.expiryHeight), inputs: tx.vin.map((i) => outpoint(i.prevout, false)), outputs: legacyOut(tx.vout), ...flows(vb) };
  }
  if (version < 1 || version > 4) throw new Error(`unsupported transaction version ${version}`);
  // v1-v4: header, [version group id], inputs, outputs, lock time, [expiry height], [Sapling value balance (v4)].
  const r = new Reader(b);
  const overwintered = (b[3] & 0x80) !== 0;
  r.bytes(4); if (overwintered) r.bytes(4);
  const inputs: PInput[] = [];
  for (let i = r.compactSize(); i > 0; i--) { inputs.push(outpoint(r.bytes(36), false)); r.bytes(r.compactSize()); r.bytes(4); }
  const outs: Array<{ value: Uint8Array; scriptPubKey: Uint8Array }> = [];
  for (let i = r.compactSize(); i > 0; i--) {
    const value = r.bytes(8); const start = r.pos; const len = r.compactSize(); r.bytes(len);
    outs.push({ value, scriptPubKey: b.subarray(start, r.pos) });
  }
  r.bytes(4);
  const expiryHeight = overwintered ? u32(r.bytes(4)) : 0;
  const vb = version === 4 ? i64(r.bytes(8)) : 0n;
  return { txid, version, expiryHeight, inputs, outputs: legacyOut(outs), ...flows([vb]) };
}
