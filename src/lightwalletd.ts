// A read-only lightwalletd client (gRPC over HTTP/2, node:http2 only) for the calls the canary makes: GetLightdInfo,
// GetLatestBlock, GetBlockRange (PQ_TRANSPARENT only), GetTransaction and GetMempoolStream. It never sends a transaction.
import http2 from 'node:http2';
import { toHex } from '../oracle/src/bytes.ts';
import { all, bytes, decode, fieldBytes, fieldVarint, message, num, str } from './proto.ts';

const SERVICE = '/cash.z.wallet.sdk.rpc.CompactTxStreamer/';
export const PQ_TRANSPARENT = 5;

export interface LightdInfo { version: string; vendor: string; chainName: string; blockHeight: number; branchId: string; pqCompactSupport: boolean }
export interface CompactPqTx { txid: string; pqVin: Array<{ prevoutTxid: string; prevoutIndex: number }> }
export interface CompactBlockPq { height: number; hash: string; txs: CompactPqTx[] }

/** Protocol-order bytes -> the txid as explorers show it (reversed hex). */
export const displayTxid = (b: Uint8Array) => toHex(b.slice().reverse());
/** The txid as explorers show it -> protocol-order bytes. */
export const protocolTxid = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex').reverse());

export function parseLightdInfo(b: Uint8Array): LightdInfo {
  const m = decode(b);
  return { version: str(m, 1), vendor: str(m, 2), chainName: str(m, 4), blockHeight: Number(num(m, 7)), branchId: str(m, 6), pqCompactSupport: num(m, 20) === 1n };
}
export function parseCompactBlock(b: Uint8Array): CompactBlockPq {
  const m = decode(b);
  const txs = all(m, 7).map((t) => {
    const tm = decode(t);
    return {
      txid: displayTxid(bytes(tm, 2)),
      pqVin: all(tm, 10).map((i) => { const im = decode(i); return { prevoutTxid: displayTxid(bytes(im, 1)), prevoutIndex: Number(num(im, 2)) }; }),
    };
  });
  return { height: Number(num(m, 2)), hash: displayTxid(bytes(m, 3)), txs };
}
export function parseRawTransaction(b: Uint8Array): { hex: string; height: bigint } {
  const m = decode(b);
  return { hex: toHex(bytes(m, 1)), height: num(m, 2) };
}
export const blockRangeRequest = (start: number, end: number) =>
  message(fieldBytes(1, fieldVarint(1, start)), fieldBytes(2, fieldVarint(1, end)), fieldVarint(3, PQ_TRANSPARENT));
export const txFilterRequest = (txid: string) => message(fieldBytes(3, protocolTxid(txid)));

/** gRPC length-prefixed frames -> messages. */
export function unframe(b: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let o = 0; o < b.length;) {
    if (o + 5 > b.length) throw new Error('truncated gRPC frame');
    if (b[o] !== 0) throw new Error('compressed gRPC frames are not supported');
    const n = new DataView(b.buffer, b.byteOffset + o + 1, 4).getUint32(0);
    if (o + 5 + n > b.length) throw new Error('truncated gRPC message');
    out.push(b.subarray(o + 5, o + 5 + n)); o += 5 + n;
  }
  return out;
}
export function frame(body: Uint8Array): Uint8Array {
  const f = new Uint8Array(5 + body.length); new DataView(f.buffer).setUint32(1, body.length); f.set(body, 5); return f;
}

export class GrpcError extends Error {
  host: string; method: string; status: string;
  constructor(host: string, method: string, status: string, detail: string) {
    super(`${host} ${method}: gRPC status ${status}${detail ? ` (${detail})` : ''}`);
    this.host = host; this.method = method; this.status = status;
  }
}

/**
 * One call. For a server stream, `maxMs` ends a stream that stays open (GetMempoolStream holds it open until the next
 * block): whatever arrived by then is returned with `cut: true`.
 */
const sessions = new Map<string, http2.ClientHttp2Session>();
function session(host: string): http2.ClientHttp2Session {
  const s = sessions.get(host);
  if (s && !s.closed && !s.destroyed) return s;
  // A host may be given as http://host:port (plain HTTP/2, for tests); otherwise TLS.
  const c = http2.connect(host.startsWith('http://') ? host : `https://${host}`);
  const forget = () => { if (sessions.get(host) === c) sessions.delete(host); };
  c.on('error', () => { forget(); c.destroy(); });
  c.on('close', forget);
  sessions.set(host, c);
  return c;
}
/** Closes every pooled connection (call once at the end of a run). */
export function closeAll(): void { for (const s of sessions.values()) s.close(); sessions.clear(); }

export function call(host: string, method: string, body: Uint8Array = new Uint8Array(), opts: { timeoutMs?: number; maxMs?: number } = {}): Promise<{ msgs: Uint8Array[]; cut: boolean }> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  return new Promise((resolve, reject) => {
    let settled = false, responded = false;
    let cutTimer: ReturnType<typeof setTimeout> | undefined;
    const done = (f: () => void) => { if (!settled) { settled = true; clearTimeout(cutTimer); f(); } };
    let client: http2.ClientHttp2Session, req: http2.ClientHttp2Stream;
    const onSessionError = (e: Error) => done(() => reject(e));
    try {
      client = session(host);
      client.once('error', onSessionError);
      req = client.request({ ':method': 'POST', ':path': SERVICE + method, 'content-type': 'application/grpc', te: 'trailers', 'user-agent': 'zcash-canary (read-only)' });
    } catch (e) { return done(() => reject(e)); }
    const chunks: Buffer[] = []; let status: string | undefined, detail = '';
    const take = (h: http2.IncomingHttpHeaders) => { if (h['grpc-status'] !== undefined) { status = String(h['grpc-status']); detail = decodeURIComponent(String(h['grpc-message'] ?? '')); } };
    req.on('response', (h) => { responded = true; take(h); }); req.on('trailers', take);
    req.on('data', (d: Buffer) => chunks.push(d));
    const finish = (cut: boolean) => done(() => {
      if (cut && !responded) return reject(new Error(`${host} ${method}: no response within ${opts.maxMs} ms`));
      if (!cut && status !== '0') return reject(new GrpcError(host, method, status ?? 'missing', detail));
      try {
        const b = Buffer.concat(chunks);
        // A cut stream may end mid-message: keep the whole messages only.
        let end = 0; for (let o = 0; o + 5 <= b.length;) { const n = b.readUInt32BE(o + 1); if (o + 5 + n > b.length) break; o += 5 + n; end = o; }
        resolve({ msgs: unframe(new Uint8Array(b.subarray(0, cut ? end : b.length))), cut });
      } catch (e) { reject(e); }
    });
    req.on('end', () => finish(false));
    req.on('error', (e) => done(() => reject(e)));
    req.setTimeout(timeoutMs, () => { req.close(); done(() => reject(new Error(`${host} ${method}: timed out after ${timeoutMs} ms`))); });
    if (opts.maxMs !== undefined) cutTimer = setTimeout(() => { req.close(); finish(true); }, opts.maxMs);
    req.on('close', () => client.off('error', onSessionError));
    req.end(frame(body));
  });
}

export const getLightdInfo = async (host: string) => parseLightdInfo((await call(host, 'GetLightdInfo')).msgs[0] ?? new Uint8Array());
export async function getLatestHeight(host: string): Promise<number> {
  const m = decode((await call(host, 'GetLatestBlock')).msgs[0] ?? new Uint8Array());
  return Number(num(m, 1));
}
export async function getBlockRangePq(host: string, start: number, end: number): Promise<CompactBlockPq[]> {
  return (await call(host, 'GetBlockRange', blockRangeRequest(start, end), { timeoutMs: 120_000 })).msgs.map(parseCompactBlock);
}
export async function getTransaction(host: string, txid: string): Promise<{ hex: string; height: bigint }> {
  const r = await call(host, 'GetTransaction', txFilterRequest(txid));
  if (!r.msgs[0]) throw new GrpcError(host, 'GetTransaction', 'empty', 'no transaction returned');
  return parseRawTransaction(r.msgs[0]);
}
/** The mempool as one server sees it, read for at most `maxMs`. */
export async function getMempool(host: string, maxMs = 20_000): Promise<{ txs: string[]; cut: boolean }> {
  const r = await call(host, 'GetMempoolStream', new Uint8Array(), { maxMs, timeoutMs: maxMs + 10_000 });
  return { txs: r.msgs.map((m) => parseRawTransaction(m).hex), cut: r.cut };
}
