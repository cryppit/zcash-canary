// Records real transactions for the parser tests: raw hex from a public lightwalletd (GetTransaction) and ZecBlock's
// independent reading of the same transaction (inputs with addresses and values, outputs, value balances). Picks one
// of each kind it finds in the last N blocks: v4/v5/v6/v7, transparent-only, deshield (shielded -> transparent),
// shielding, and v7 with PQ outputs or inputs. Read-only. Usage: node tools/record-fixtures.ts [blocks]
import fs from 'node:fs';
import { call, getLatestHeight, getTransaction } from '../../src/lightwalletd.ts';
import { all, bytes, decode, fieldBytes, fieldVarint, message } from '../../src/proto.ts';

const HOST = 'zec.rocks:443';
const span = Number(process.argv[2] ?? 400);
const tip = await getLatestHeight(HOST);
const range = message(fieldBytes(1, fieldVarint(1, tip - span)), fieldBytes(2, fieldVarint(1, tip - 3)), ...[1, 2, 3, 4, 5].map((p) => fieldVarint(3, p)));
const blocks = (await call(HOST, 'GetBlockRange', range, { timeoutMs: 120_000 })).msgs.map((b) => decode(b));
const txids = blocks.flatMap((m) => all(m, 7).slice(1).map((t) => Buffer.from(bytes(decode(t), 2)).reverse().toString('hex')));
console.log(`tip ${tip}: ${blocks.length} blocks, ${txids.length} non-coinbase txs`);

const want = new Map<string, unknown>();
const kindOf = (z: any): string[] => {
  const k = [`v${z.version}`];
  const vb = ['valueBalanceSaplingZat', 'valueBalanceOrchardZat', 'valueBalanceIronwoodZat'].map((f) => BigInt(z[f] ?? '0'));
  if (vb.some((v) => v > 0n) && z.outputs?.length) k.push('deshield');
  if (vb.some((v) => v < 0n) && z.inputs?.length) k.push('shielding');
  if (!z.hasSapling && !z.hasOrchard && !z.hasIronwood && z.inputs?.length && z.outputs?.length) k.push('transparent-only');
  if (z.version === 7 && (z.outputs ?? []).some((o: any) => !o.address || String(o.address).length > 40)) k.push('pq-or-unaddressed-output');
  return k;
};
const goal = ['v4', 'v5', 'v6', 'v7', 'deshield', 'shielding', 'transparent-only', 'pq-or-unaddressed-output'];
const have = new Set<string>();
for (const txid of txids.reverse()) {
  if (goal.every((g) => have.has(g)) || want.size >= 14) break;
  await new Promise((r) => setTimeout(r, 400));
  const r = await fetch(`https://api.zecblock.com/v1/transactions/${txid}`, { headers: { 'user-agent': 'canary-watch fixtures (read-only)' } });
  if (!r.ok) continue;
  const z = (await r.json()).data;
  const k = kindOf(z);
  if (!k.some((x) => !have.has(x))) continue;
  const raw = await getTransaction(HOST, txid);
  want.set(txid, { txid, kinds: k, height: Number(raw.height), hex: raw.hex, zecblock: z });
  k.forEach((x) => have.add(x));
  console.log(txid.slice(0, 12), k.join(','));
}
fs.writeFileSync(new URL('../test/data/fixtures.json', import.meta.url), JSON.stringify({
  source: `${HOST} GetTransaction + api.zecblock.com/v1/transactions, blocks ${tip - span}-${tip - 3}`, recorded: new Date().toISOString(),
  missingKinds: goal.filter((g) => !have.has(g)), txs: [...want.values()] }, null, 1));
console.log('missing kinds:', goal.filter((g) => !have.has(g)).join(', ') || 'none');
process.exit(0);
