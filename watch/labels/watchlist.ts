// Builds the watch list: the largest transparent Zcash addresses, addresses and balances only (no owner names: the feed
// leaves it to the reader to work out who holds an address). Read-only, keyless:
//   - ranking: ZecBlock's rich list (https://api.zecblock.com/v1/addresses/rich-list, pages of 100), and
//   - a sanity check against Blockchair's top 100 (https://api.blockchair.com/zcash/addresses?s=balance(desc)), so a
//     broken or stale source can't silently replace the list.
// Writes labels/labels.json. Usage: node labels/watchlist.ts [--top=300]
import fs from 'node:fs';

const TOP = Number(process.argv.slice(2).find((a) => a.startsWith('--top='))?.slice(6) ?? 300);
const MIN_OVERLAP = 0.8; // of Blockchair's top 100 that must also be in ZecBlock's top 100
const UA = 'canary-watch-watchlist/1 (read-only)';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function getJson(url: string): Promise<any> {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': UA } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

const rows: Array<{ address: string; balanceZat: string }> = [];
let height = 0;
for (let off = 0; off < TOP; off += 100) {
  if (off) await sleep(500);
  const page = await getJson(`https://api.zecblock.com/v1/addresses/rich-list?limit=100&offset=${off}`);
  if (!height) height = Number(page.meta.indexedHeight);
  else if (Number(page.meta.indexedHeight) !== height) throw new Error(`ZecBlock page ${off} is at height ${page.meta.indexedHeight}, page 0 at ${height}: try again`);
  for (const a of page.data.addresses) rows.push({ address: String(a.address), balanceZat: String(a.balanceZat) });
}
const list = rows.filter((r) => /^t[13][1-9A-HJ-NP-Za-km-z]{33}$/.test(r.address) && BigInt(r.balanceZat) > 0n).slice(0, TOP);
if (new Set(list.map((r) => r.address)).size !== list.length) throw new Error('ZecBlock returned the same address twice');

await sleep(2_000);
const bc = await getJson('https://api.blockchair.com/zcash/addresses?s=balance(desc)&limit=100');
const theirs = new Set<string>(bc.data.map((x: { address: string }) => x.address));
const ours = new Set(list.slice(0, 100).map((r) => r.address));
const overlap = [...theirs].filter((a) => ours.has(a)).length / Math.max(1, theirs.size);
if (overlap < MIN_OVERLAP) throw new Error(`only ${(overlap * 100).toFixed(0)}% of Blockchair's top 100 is in ZecBlock's top 100: not writing a new list`);

const out = {
  generated: new Date().toISOString(), height, rankingSource: 'https://api.zecblock.com/v1/addresses/rich-list',
  crossCheck: `${(overlap * 100).toFixed(0)}% of Blockchair's top 100 (by balance) is in this list's top 100`,
  note: 'Addresses and balances only. Who holds an address is for the reader to work out.',
  addresses: list.map((r, i) => ({ rank: i + 1, ...r })),
};
fs.writeFileSync(new URL('labels.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
console.log(`wrote labels/labels.json: ${list.length} addresses at height ${height}; ${out.crossCheck}`);
