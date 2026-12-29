// Reads each watched address's last 30 days of balance changes and writes labels/baselines.json (peak, usual daily
// outflow, usual daily send count, usual busiest hour) for the watcher's fresh start. Read-only, keyless: Blockchair's public address API
// (2 request points per page of up to 10,000 entries; the free tier allows 30 requests a minute), one request every
// 2.5 s. Usage: node tools/baselines.ts [--only <address>]
// An address whose history can't be read in full is written with complete: false, and the watcher ignores it.
import fs from 'node:fs';
import { baseline, type BalanceChange, type BaselineFile } from '../src/baseline.ts';
import { DEFAULTS } from '../src/engine.ts';

const labels = JSON.parse(fs.readFileSync(new URL('../labels/labels.json', import.meta.url), 'utf8'));
const onlyAt = process.argv.indexOf('--only');
const addresses: string[] = onlyAt > 0 ? [process.argv[onlyAt + 1]] : labels.addresses.map((a: { address: string }) => a.address);
const SPAN = 30 * DEFAULTS.dailyBlocks;
const PAGE = 10_000, GAP_MS = 2_500, MAX_PAGES = 6;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let last = 0;
async function get(url: string): Promise<any> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = last + GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    const r = await fetch(url, { headers: { accept: 'application/json' } });
    if (r.ok) return r.json();
    if (r.status === 402 || r.status === 429 || r.status === 430 || r.status >= 500) { await sleep(30_000 * (attempt + 1)); continue; }
    throw new Error(`HTTP ${r.status}`);
  }
  throw new Error('gave up after 4 tries (rate limit or server errors)');
}

const out: BaselineFile & { fetchedAt: string; source: string; window: string } = {
  tip: 0, fetchedAt: new Date().toISOString(), source: 'https://api.blockchair.com/zcash/dashboards/address/{address}?transaction_details=true',
  window: `30 days = ${SPAN} blocks of 25 s`, addresses: {},
};
let n = 0;
for (const a of addresses) {
  n++;
  try {
    const seen = new Map<string, BalanceChange>();
    let balance = 0n, tip = 0, complete = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const d = await get(`https://api.blockchair.com/zcash/dashboards/address/${a}?transaction_details=true&limit=${PAGE},0&offset=${page * PAGE},0`);
      const row = d.data?.[a];
      if (!row) throw new Error('address missing from the answer');
      if (page === 0) { balance = BigInt(row.address.balance); tip = Number(d.context.state); }
      const txs: Array<{ block_id: number; hash: string; balance_change: number | string }> = row.transactions ?? [];
      for (const t of txs) seen.set(t.hash, { height: Number(t.block_id), change: BigInt(t.balance_change) });
      const oldest = txs.length ? Math.min(...txs.map((t) => Number(t.block_id)).filter((h) => h > 0)) : 0;
      // Done once a page reaches past the window, or the address has no more history.
      if (txs.length < PAGE || (oldest > 0 && tip - oldest >= SPAN)) { complete = true; break; }
    }
    if (!out.tip) out.tip = tip;
    const changes = [...seen.values()];
    const b = baseline(changes, balance, tip);
    const inWindow = changes.filter((c) => c.height > 0 && c.height <= tip && tip - c.height < SPAN).length;
    out.addresses[a] = { peak30d: b.peak30d.toString(), medianDailyOutflow: b.medianDailyOutflow.toString(), dailyOutflowTxs: b.dailyOutflowTxs,
      busiestHour: b.busiestHour.toString(), complete,
      ...{ balance: balance.toString(), tip, txsInWindow: inWindow } } as BaselineFile['addresses'][string];
    console.log(`${n}/${addresses.length} ${a} ${complete ? 'ok' : 'INCOMPLETE'} txs30d=${inWindow} peak=${b.peak30d / 100_000_000n} median/day=${b.medianDailyOutflow / 100_000_000n} sends/day=${b.dailyOutflowTxs} busiest-hour=${b.busiestHour / 100_000_000n}`);
  } catch (e) {
    console.log(`${n}/${addresses.length} ${a} FAILED ${(e as Error).message}`);
    out.addresses[a] = { peak30d: '0', medianDailyOutflow: '0', dailyOutflowTxs: 0, busiestHour: '0', complete: false };
  }
}
// The file's height is the lowest one any address was read at, so the watcher's age check is never too generous.
out.tip = Math.min(...Object.values(out.addresses).map((x: any) => x.tip ?? Infinity), out.tip || Infinity);
const file = onlyAt > 0 ? new URL('../labels/baselines.only.json', import.meta.url) : new URL('../labels/baselines.json', import.meta.url);
fs.writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${file.pathname}: ${Object.values(out.addresses).filter((x) => x.complete).length}/${addresses.length} complete, height ${out.tip}`);
