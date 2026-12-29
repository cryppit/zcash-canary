// The Chain port over public lightwalletd servers, with failover. Shared by the live watcher and the backtest.
import { call, getTransaction } from '../../src/lightwalletd.ts';
import { fieldBytes, fieldVarint, message } from '../../src/proto.ts';
import type { Chain } from './watcher.ts';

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
  };
}
