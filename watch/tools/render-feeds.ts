// Renders the feed files from an alert log (JSONL, one stored alert per line) into a directory next to the watch page.
// Usage: node tools/render-feeds.ts <alerts.jsonl> <out-dir>   (addresses only: no owner names are added)
import fs from 'node:fs';
import path from 'node:path';
import { renderFeeds, type Stored } from '../src/feed.ts';

const [logPath, outDir] = process.argv.slice(2);
const log: Stored[] = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const files = renderFeeds(log);
for (const [rel, body] of Object.entries(files)) { const p = path.join(outDir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); }
for (const f of ['index.html', 'watch.js', 'watch-core.js', 'watch.css', 'icon.svg']) fs.copyFileSync(new URL(`../site/${f}`, import.meta.url), path.join(outDir, f));
console.log(`${Object.keys(files).length} feed files + page -> ${outDir}`);
