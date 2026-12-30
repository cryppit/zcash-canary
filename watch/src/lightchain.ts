// The Chain port over public lightwalletd servers, with failover. Shared by the live watcher and the backtest.
import { call, displayTxid, getLatestHeight, getTransaction } from '../../src/lightwalletd.ts';
import { all, bytes, decode, fieldBytes, fieldVarint, message, num, str } from '../../src/proto.ts';
import { PULL_MAX, type Chain, type PulledUtxo } from './watcher.ts';

// Three operators and two server programs (probe of 28 Dec 2026, tools/probe.ts: all five calls identical):
// zec.rocks (ECC lightwalletd), Cake Wallet (ECC lightwalletd), Zcash Labs' fastz.cash (Ztreamer). ZecBlock's server
// (Ztreamer) is a fallback for lookups only.
export const DEFAULT_HOSTS = ['zec.rocks:443', 'zec-node.cakewallet.com:443', 'eu.fastz.cash:443'];
export const FALLBACK_HOSTS = ['lightwalletd.mainnet.cipherscan.app:443'];

export async function anyHost<T>(hosts: string[], f: (h: string) => Promise<T>): Promise<T> {
  let last: unknown;
  for (const h of hosts) { try { return await f(h); } catch (e) { last = e; } }
  throw last;
}

/** GetAddressUtxosArg: addresses (1, repeated), startHeight (2), maxEntries (3). */
export const addressUtxosRequest = (addresses: string[], max: number) =>
  message(...addresses.map((a) => fieldBytes(1, new TextEncoder().encode(a))), fieldVarint(2, 1), fieldVarint(3, max));

/** GetAddressUtxosReplyList: each reply is txid (1, protocol byte order), index (2), script (3), valueZat (4), height (5),
 * address (6). Byte order checked live on 30 Dec 2026 against GetTransaction on lightwalletd and Ztreamer. */
export function parseAddressUtxos(list: Uint8Array): PulledUtxo[] {
  return all(decode(list), 1).map(decode).map((u) => ({
    txid: displayTxid(bytes(u, 1)), index: Number(num(u, 2)), address: str(u, 6), value: num(u, 4), height: Number(num(u, 5)) }));
}

export function lightChain(hosts: string[] = DEFAULT_HOSTS): Chain {
  return {
    getTransaction: (txid) => anyHost(hosts, async (h) => (await getTransaction(h, txid)).hex),
    // GetTaddressTxids streams the address's mined transactions in a height range; one message is enough to know it.
    hasHistoryBefore: (address, height) => anyHost(hosts, async (h) => {
      const range = message(fieldBytes(1, fieldVarint(1, 1)), fieldBytes(2, fieldVarint(1, Math.max(1, height - 1))));
      const r = await call(h, 'GetTaddressTxids', message(fieldBytes(1, new TextEncoder().encode(address)), fieldBytes(2, range)), { maxMs: 6000, timeoutMs: 15_000 });
      if (r.msgs.length) return true;
      if (r.cut) throw new Error(`${h}: no answer on ${address}'s history within 6 s`);
      return false;
    }).catch(() => true), // if no server can say, treat it as known: never call an address fresh without evidence
    // One call for all the addresses; a failure is the watcher's to retry (it keeps reading inputs meanwhile).
    // The server's tip is read first: one behind the watcher is skipped (it would list coins already seen spent).
    getAddressUtxos: (addresses, minHeight) => anyHost(hosts, async (h) => {
      const tip = await getLatestHeight(h);
      if (tip < minHeight) throw new Error(`${h}: tip ${tip} is below ${minHeight}`);
      const r = await call(h, 'GetAddressUtxos', addressUtxosRequest(addresses, PULL_MAX), { timeoutMs: 30_000 });
      return { tip, utxos: parseAddressUtxos(r.msgs[0] ?? new Uint8Array()) };
    }),
  };
}
