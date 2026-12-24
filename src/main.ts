// node src/main.ts --saved <file> --out <dir> [--servers host:port,...]
// Loads the saved state (a missing file means a first run from NU8 activation), runs once, writes <dir>/status.json
// (public) and the new saved state (private: keep it out of the published site). Exit code 2 when a key is flagged,
// so a scheduled run fails loudly; 0 otherwise (a server error shows on the page as an error verdict).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { closeAll } from './lightwalletd.ts';
import { runOnce, type Saved } from './run.ts';
import { DEFAULT_SERVERS, lightwalletdSource } from './source.ts';

const arg = (name: string) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
const savedPath = arg('--saved'), outDir = arg('--out');
if (!savedPath || !outDir) { console.error('usage: node src/main.ts --saved <file> --out <dir> [--servers host:port,...]'); process.exit(64); }
const servers = arg('--servers')?.split(',') ?? DEFAULT_SERVERS;

let prev: Saved | null = null;
if (existsSync(savedPath)) {
  const s = JSON.parse(readFileSync(savedPath, 'utf8')) as Saved;
  if (typeof s.scannedTo !== 'number' || s.keys?.version !== 1 || !Array.isArray(s.keys.seen)) throw new Error(`${savedPath} is not a canary state file`);
  prev = s;
}
const log = (m: string) => console.error(m);
const src = await lightwalletdSource(servers, log);
const t0 = Date.now();
const { status, saved } = await runOnce(prev, src, { now: new Date().toISOString() });
closeAll();
mkdirSync(outDir, { recursive: true }); mkdirSync(dirname(savedPath), { recursive: true });
writeFileSync(join(outDir, 'status.json'), JSON.stringify(status, null, 1) + '\n');
writeFileSync(savedPath, JSON.stringify(saved) + '\n');
console.error(`${status.verdict}: blocks ${status.start}-${status.scannedTo} of tip ${status.tip} via ${status.server} (${status.blocks.scannedThisRun} new), ` +
  `${status.blocks.signatures} signatures from ${status.blocks.keys} keys in ${status.blocks.pqTxs} PQ transactions; mempool ${status.mempool.txs} txs, ` +
  `${status.mempool.pqTxs} with PQ inputs, ${status.mempool.signatures} signatures; flagged keys ${status.flagged.keys}; ${((Date.now() - t0) / 1000).toFixed(1)} s` +
  (status.errors.length ? `\nerrors: ${status.errors.join(' | ')}` : '') + (status.unchecked.length ? `\nunchecked: ${status.unchecked.join(' | ')}` : ''));
process.exit(status.verdict === 'flagged' ? 2 : 0);
