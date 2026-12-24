// A Source over public lightwalletd servers: the first server that is on Mainnet, at NU8's branch ID and serves PQ
// compact data answers each call; a failed call is retried on the next one. Every answer names the server it came from.
import { getBlockRangePq, getLatestHeight, getLightdInfo, getMempool, getTransaction, type LightdInfo } from './lightwalletd.ts';
import { scrub, type Source } from './run.ts';

export const NU8_BRANCH_ID = '42e13092';
export const DEFAULT_SERVERS = ['zec.rocks:443', 'na.zec.rocks:443', 'eu.zec.rocks:443', 'lightwalletd.mainnet.cipherscan.app:443'];

export function usable(info: LightdInfo): string | null {
  if (info.chainName !== 'main') return `chain ${info.chainName || 'unknown'}`;
  if (info.branchId.toLowerCase() !== NU8_BRANCH_ID) return `branch ID ${info.branchId || 'unknown'}`;
  if (!info.pqCompactSupport) return 'no PQ compact support';
  return null;
}

export async function lightwalletdSource(servers = DEFAULT_SERVERS, logRaw: (s: string) => void = () => {}): Promise<Source & { servers: string[] }> {
  const log = (m: string) => logRaw(scrub(m)); // the Actions log is public
  const ok: string[] = [];
  for (const h of servers) {
    try { const why = usable(await getLightdInfo(h)); if (why) log(`skip ${h}: ${why}`); else ok.push(h); }
    catch (e) { log(`skip ${h}: ${(e as Error).message}`); }
  }
  if (ok.length === 0) throw new Error(`no usable lightwalletd server among ${servers.join(', ')}`);
  let used = ok[0];
  const any = async <T>(f: (h: string) => Promise<T>): Promise<T> => {
    let last: unknown;
    for (const h of ok) { try { const r = await f(h); used = h; return r; } catch (e) { last = e; log(`${h}: ${(e as Error).message}`); } }
    throw last;
  };
  return {
    get name() { return used; },
    servers: ok,
    latestHeight: () => any(getLatestHeight),
    blockRangePq: (s, e) => any((h) => getBlockRangePq(h, s, e)),
    transaction: (txid) => any(async (h) => (await getTransaction(h, txid)).hex),
    mempool: () => any((h) => getMempool(h)),
  };
}
