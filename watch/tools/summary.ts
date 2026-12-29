// Prints the latency summary for one recording: node tools/summary.ts data/latency-....jsonl
import fs from 'node:fs';
import { quantile, summarize, type Event } from '../src/summary.ts';

const lines = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const WARMUP_MS = 120_000; // two minutes: transactions already waiting when the recording began are not counted
const s = summarize(lines.filter((e) => e.t === 'start' || e.t === 'mempool' || e.t === 'block') as Event[], WARMUP_MS);
const q = (a: number[]) => `n=${a.length} median=${quantile(a, 0.5)} p95=${quantile(a, 0.95)} min=${a[0] ?? null} max=${a.at(-1) ?? null}`;
for (const [h, v] of Object.entries(s.hosts)) {
  console.log(`${h}: ${v.blocks} blocks, ${v.seenFirst}/${v.blockTxs} block txs seen in mempool first (${v.blockTxs ? Math.round(100 * v.seenFirst / v.blockTxs) : 0}%)`);
  console.log(`  warning before block seen (s): ${q(v.leadSeconds)}`);
}
for (const [k, v] of Object.entries(s.crossHostSeconds)) console.log(`first sighting ${k} (s): ${q(v)}`);
for (const [k, v] of Object.entries(s.blockSeenDeltaSeconds)) console.log(`block seen ${k} (s): ${q(v)}`);
const errs = lines.filter((e) => e.t === 'error' || e.t === 'unreadable');
console.log(`errors: ${errs.length}${errs.length ? ' e.g. ' + JSON.stringify(errs[0]) : ''}`);
console.log(`stream reconnects: ${lines.filter((e) => e.t === 'stream-end').length}`);
