// The few protobuf pieces the lightwalletd messages need: varints, length-delimited fields, and a decoder that returns
// every field by number. No dependency.
export type Field = bigint | Uint8Array;
export type Message = Map<number, Field[]>;

export function varint(n: bigint | number): Uint8Array {
  let x = BigInt(n); const out: number[] = [];
  if (x < 0n) throw new RangeError('negative varint');
  do { let b = Number(x & 0x7fn); x >>= 7n; if (x > 0n) b |= 0x80; out.push(b); } while (x > 0n);
  return Uint8Array.from(out);
}
const cat = (parts: Uint8Array[]) => { const n = parts.reduce((a, p) => a + p.length, 0); const o = new Uint8Array(n); let i = 0; for (const p of parts) { o.set(p, i); i += p.length; } return o; };
export const fieldVarint = (no: number, v: bigint | number) => cat([varint(no << 3), varint(v)]);
export const fieldBytes = (no: number, b: Uint8Array) => cat([varint((no << 3) | 2), varint(b.length), b]);
export const message = (...fields: Uint8Array[]) => cat(fields);

export function decode(buf: Uint8Array): Message {
  const out: Message = new Map(); let o = 0;
  const rv = () => { let x = 0n, s = 0n; for (;;) { if (o >= buf.length) throw new Error('truncated varint'); const b = buf[o++]; x |= BigInt(b & 0x7f) << s; if (!(b & 0x80)) return x; s += 7n; if (s > 70n) throw new Error('varint too long'); } };
  while (o < buf.length) {
    const key = Number(rv()); const no = key >> 3, wire = key & 7; let v: Field;
    if (wire === 0) v = rv();
    else if (wire === 2) { const n = Number(rv()); if (o + n > buf.length) throw new Error('truncated field'); v = buf.subarray(o, o + n); o += n; }
    else if (wire === 1) { v = buf.subarray(o, o + 8); o += 8; }
    else if (wire === 5) { v = buf.subarray(o, o + 4); o += 4; }
    else throw new Error(`unsupported wire type ${wire}`);
    if (!out.has(no)) out.set(no, []);
    out.get(no)!.push(v);
  }
  return out;
}
export const num = (m: Message, no: number): bigint => { const v = m.get(no)?.[0]; return typeof v === 'bigint' ? v : 0n; };
export const bytes = (m: Message, no: number): Uint8Array => { const v = m.get(no)?.[0]; return v instanceof Uint8Array ? v : new Uint8Array(); };
export const all = (m: Message, no: number): Uint8Array[] => (m.get(no) ?? []).filter((v): v is Uint8Array => v instanceof Uint8Array);
export const str = (m: Message, no: number) => new TextDecoder().decode(bytes(m, no));
