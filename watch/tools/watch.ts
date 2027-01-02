// The live watcher (step 4): seeds the engine from labels/labels.json and each watched address's unspent outputs, then
// streams every server's mempool and polls its blocks. Read-only; alerts go to data/alerts.jsonl and health to
// data/health.json (local only: publishing is a later step). Usage: node tools/watch.ts [hours] [host ...]
// Restart-safe: data/checkpoint.json is saved every 30 s and on stop; the next start resumes from its safe height and
// replays the missed blocks before opening the mempool streams. A changed watch list or rule set starts fresh.
import http2 from 'node:http2';
import fs from 'node:fs';
import { call, frame, getLatestHeight } from '../../src/lightwalletd.ts';
import { all, bytes, decode, fieldBytes, fieldVarint, message, num, str } from '../../src/proto.ts';
import { FrameReader } from '../src/frames.ts';
import { stopAfter } from '../src/timer.ts';
import { applyBaselines, type BaselineFile } from '../src/baseline.ts';
import { DEFAULTS, initState, type Alert, type ClusterSeed, type Watch } from '../src/engine.ts';
import { watchList } from '../src/watchlist.ts';
import { CheckpointMismatch, Watcher, type Chain, type Utxo } from '../src/watcher.ts';
import { anyHost, lightChain, DEFAULT_HOSTS, FALLBACK_HOSTS } from '../src/lightchain.ts';
import { PushPolicy } from '../src/push.ts';
import { renderFeeds, type Stored } from '../src/feed.ts';
import { heartbeat } from '../src/heartbeat.ts';
import path from 'node:path';

const SERVICE = '/cash.z.wallet.sdk.rpc.CompactTxStreamer/';
const args = process.argv.slice(2);
const hours = Number(args[0] ?? 72);
const hosts = args.length > 1 ? args.slice(1) : DEFAULT_HOSTS;
const lookupHosts = [...hosts, ...FALLBACK_HOSTS.filter((h) => !hosts.includes(h))];
const dataDir = new URL('../data/', import.meta.url);
fs.mkdirSync(dataDir, { recursive: true }); // git-ignored, so a fresh checkout has none
// Alerts and dry-run pushes are appended synchronously: the checkpoint records an alert as seen, so a line still in a
// write buffer at exit would be lost for good.
const alertsFile = new URL('alerts.jsonl', dataDir);
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);
let stopping = false;

// ---- watch list from the label table ----
const labels = JSON.parse(fs.readFileSync(new URL('../labels/labels.json', import.meta.url), 'utf8'));
const watches: Watch[] = watchList(labels); // addresses only: no owner names, no exchange flags

// ---- chain port over lightwalletd, with failover (src/lightchain.ts) ----
const any = <T,>(f: (h: string) => Promise<T>) => anyHost(lookupHosts, f);
const chain: Chain = lightChain(lookupHosts);

// ---- seed: unspent outputs of every watched address ----
async function utxosOf(addresses: string[]): Promise<Utxo[]> {
  const out: Utxo[] = [];
  for (let i = 0; i < addresses.length; i += 10) {
    const batch = addresses.slice(i, i + 10);
    const req = message(...batch.map((a) => fieldBytes(1, new TextEncoder().encode(a))), fieldVarint(2, 0));
    const r = await any((h) => call(h, 'GetAddressUtxosStream', req, { timeoutMs: 300_000 }));
    for (const m of r.msgs) {
      const d = decode(m);
      out.push({ address: str(d, 6), txid: Buffer.from(bytes(d, 1)).reverse().toString('hex'), index: Number(num(d, 2)), value: num(d, 4) });
    }
  }
  return out;
}

let tip0 = await any(getLatestHeight); // a fresh start moves this to the tip after seeding
const checkpointFile = new URL('checkpoint.json', dataDir);
let saved: string | null = null;
try { saved = fs.readFileSync(checkpointFile, 'utf8'); } catch { /* first run */ }

async function seedFresh() {
  log(`tip ${tip0}; seeding ${watches.length} addresses from labels (height ${labels.height})`);
  const utxos = await utxosOf(watches.map((w) => w.address));
  const byAddr = new Map<string, bigint>();
  for (const u of utxos) byAddr.set(u.address, (byAddr.get(u.address) ?? 0n) + u.value);
  const seedsMap = new Map<string, ClusterSeed>();
  for (const w of watches) {
    const s = seedsMap.get(w.cluster) ?? { cluster: w.cluster, balance: 0n, peak30d: 0n, medianDailyOutflow: 0n, dailyOutflowTxs: 0 };
    s.balance += byAddr.get(w.address) ?? 0n; s.peak30d = s.balance; seedsMap.set(w.cluster, s);
  }
  const labelTotal = labels.addresses.reduce((t: bigint, a: any) => t + BigInt(a.balanceZat), 0n);
  const utxoTotal = [...byAddr.values()].reduce((t, v) => t + v, 0n);
  log(`seeded ${utxos.length} utxos, ${utxoTotal / 100_000_000n} ZEC now vs ${labelTotal / 100_000_000n} ZEC in labels; ${seedsMap.size} clusters`);
  // Each address's last 30 days (tools/baselines.ts), so a busy wallet's routine sends don't alert on day one.
  let file: BaselineFile | null = null;
  try { file = JSON.parse(fs.readFileSync(new URL('../labels/baselines.json', import.meta.url), 'utf8')); } catch { /* none */ }
  const b = applyBaselines([...seedsMap.values()], file, tip0);
  log(b.note);
  return { utxos, seeds: b.seeds };
}
let alertCount = 0;
// Pushes are DRY-RUN only: logged to data/push-dryrun.jsonl to measure volume. Nothing is sent anywhere.
// The push cap is saved with each checkpoint, so a restart can't release a burst of pushes the cap was holding back.
const pushStateFile = new URL('push-state.json', dataDir);
let savedPush: { recent: number[]; held: number } | undefined;
try { savedPush = JSON.parse(fs.readFileSync(pushStateFile, 'utf8')); } catch { /* first run */ }
const policy = new PushPolicy({}, savedPush);
const pushFile = new URL('push-dryrun.jsonl', dataDir);
// The feeds are rebuilt from every alert ever recorded (data/alerts.jsonl), so a restart keeps the published history.
const stored: Stored[] = [];
try { for (const l of fs.readFileSync(new URL('alerts.jsonl', dataDir), 'utf8').split('\n')) if (l.trim()) stored.push(JSON.parse(l)); } catch { /* none yet */ }
const emit = (a: Alert) => {
  // An alert at or below the start tip can only come from replaying blocks missed while the watcher was down.
  const rec = { ...a, observedAt: new Date().toISOString(), ...(a.height > 0 && a.height <= tip0 ? { caughtUp: true } : {}) }; // drop notices carry height 0
  stored.push(JSON.parse(show(rec)));
  for (const p of policy.offer(a)) fs.appendFileSync(pushFile, show({ at: rec.observedAt, topics: p.topics, moreSince: p.moreSince, breakthrough: p.breakthrough, id: a.id }) + '\n');
  alertCount++; fs.appendFileSync(alertsFile, show(rec) + '\n');
  log(`ALERT ${a.rule} ${a.status} ${a.cluster} ${(Number(a.amountZat) / 1e8).toFixed(2)} ZEC ${a.txids.join(',').slice(0, 80)}`);
};
const agree = Math.min(2, hosts.length);
let made: Watcher | null = null;
if (saved) {
  try {
    made = Watcher.restore(saved, { engine: initState(DEFAULTS, watches, []), chain, utxos: [], agree, emit, log });
    log(`resumed from checkpoint at safe height ${made.health().safeHeight}; ${tip0 - made.health().safeHeight} blocks to catch up`);
  } catch (e) {
    if (!(e instanceof CheckpointMismatch)) throw e;
    log(`checkpoint not used (${e.message}); starting fresh`);
  }
}
if (!made) {
  const { utxos, seeds } = await seedFresh();
  // The coin snapshot already reflects blocks mined while seeding, so watching starts after the tip read now. A move in
  // those few blocks may be missed (its coin can be gone from the snapshot); say so rather than replay them wrongly.
  const seededTip = await any(getLatestHeight);
  if (seededTip > tip0) log(`blocks ${tip0 + 1}-${seededTip} were mined while seeding: moves in them are not checked`);
  tip0 = seededTip;
  made = new Watcher({ engine: initState(DEFAULTS, watches, seeds), chain, utxos, agree, emit, log, startHeight: tip0 });
}
const watcher: Watcher = made;
async function saveCheckpoint() {
  const tmp = new URL('checkpoint.json.tmp', dataDir);
  fs.writeFileSync(tmp, await watcher.checkpoint());
  fs.renameSync(tmp, checkpointFile); // atomic: a crash mid-write never leaves a half file
  const ptmp = new URL('push-state.json.tmp', dataDir);
  fs.writeFileSync(ptmp, JSON.stringify(policy.state()));
  fs.renameSync(ptmp, pushStateFile);
}

// ---- live loops ----
const tips = new Map<string, number>();
const okAt = new Map<string, string>(); // each server's last successful poll, for the heartbeat
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const start0 = watcher.health().safeHeight; // blocks after this are read (missed ones first, after a restart)
const w = watcher;
async function mempoolLoop(host: string) {
  while (!stopping) {
    try {
      await new Promise<void>((resolve, reject) => {
        const c = http2.connect(`https://${host}`); c.on('error', reject);
        const req = c.request({ ':method': 'POST', ':path': SERVICE + 'GetMempoolStream', 'content-type': 'application/grpc', te: 'trailers', 'user-agent': 'canary-watch (read-only)' });
        const r = new FrameReader();
        req.on('data', (d: Buffer) => { for (const m of r.push(d)) {
          const hex = Buffer.from(bytes(decode(m), 1)).toString('hex');
          w.onMempool(host, hex, (tips.get(host) ?? tip0) + 1).catch((e) => { w.error(host); log(`${host} mempool tx: ${(e as Error).message}`); });
        } });
        req.on('error', reject); req.on('close', () => { c.close(); resolve(); });
        req.end(frame(new Uint8Array()));
      });
    } catch (e) { w.error(host); log(`${host} mempool stream: ${(e as Error).message}`); await new Promise((r) => setTimeout(r, 3000)); }
  }
}
const rangeAll = (s: number, e: number) => message(fieldBytes(1, fieldVarint(1, s)), fieldBytes(2, fieldVarint(1, e)), ...[1, 2, 3, 4, 5].map((p) => fieldVarint(3, p)));
async function blockLoop(host: string) {
  let last = start0;
  while (!stopping) {
    try {
      const tip = await getLatestHeight(host);
      tips.set(host, tip); okAt.set(host, new Date().toISOString());
      while (tip > last && !stopping) {
        const end = Math.min(tip, last + 200); // catch-up after a restart goes in chunks
        // Re-read the last 3 blocks too: a server that briefly had another block at a height (short reorg) corrects it here.
        const r = await call(host, 'GetBlockRange', rangeAll(Math.max(start0 + 1, last - 2), end), { timeoutMs: 120_000 });
        for (const b of r.msgs) {
          const m = decode(b);
          await w.onBlock(host, Number(num(m, 2)), Buffer.from(bytes(m, 3)).reverse().toString('hex'), all(m, 7).map((t) => Buffer.from(bytes(decode(t), 2)).reverse().toString('hex')));
        }
        last = end;
      }
      // A height that is still unconfirmed below the re-read window (servers disagreed, one was down) is asked again,
      // so the safe height cannot stall for the rest of the run.
      const safe = w.health().safeHeight;
      if (!stopping && safe >= start0 && safe < last - 2) {
        const r = await call(host, 'GetBlockRange', rangeAll(safe + 1, Math.min(safe + 3, last)), { timeoutMs: 60_000 });
        for (const b of r.msgs) {
          const m = decode(b);
          await w.onBlock(host, Number(num(m, 2)), Buffer.from(bytes(m, 3)).reverse().toString('hex'), all(m, 7).map((t) => Buffer.from(bytes(decode(t), 2)).reverse().toString('hex')));
        }
      }
    } catch (e) { w.error(host); log(`${host} blocks: ${(e as Error).message}`); }
    await sleep(2000);
  }
}
// The mempool streams open once the missed blocks are replayed (coins created in them must be indexed first), or after
// 10 minutes regardless, so a stalled catch-up never leaves the mempool unwatched.
async function mempoolAfterCatchUp(host: string) {
  const until = Date.now() + 600_000;
  while (!stopping && w.health().safeHeight < tip0 && Date.now() < until) await sleep(1000);
  if (w.health().safeHeight < tip0) log(`catch-up not finished (safe ${w.health().safeHeight} < ${tip0}); opening ${host} mempool anyway`);
  else if (start0 < tip0) log(`caught up ${tip0 - start0} blocks; opening ${host} mempool`);
  await mempoolLoop(host);
}
// Feeds + watch page, rebuilt every minute into data/site/ (local; publishing them is a separate step).
const siteDir = new URL('site/', dataDir).pathname;
const feedTimer = setInterval(() => {
  try {
    for (const [rel, body] of Object.entries(renderFeeds(stored))) { const p = path.join(siteDir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); }
    for (const f of ['index.html', 'watch.js', 'watch-core.js', 'watch.css', 'icon.svg']) fs.copyFileSync(new URL(`../site/${f}`, import.meta.url), path.join(siteDir, f));
  } catch (e) { log(`feeds: ${(e as Error).message}`); }
}, 60_000);
const healthTimer = setInterval(() => {
  const at = new Date().toISOString();
  fs.writeFileSync(new URL('health.json', dataDir), show({ at, alerts: alertCount, ...w.health(), tips: Object.fromEntries(tips), sizes: w.sizes(), rssMB: Math.round(process.memoryUsage().rss / 1e6) }) + '\n');
  try { // public heartbeat next to the feeds (write + rename, so a reader never sees half a file)
    fs.mkdirSync(siteDir, { recursive: true });
    fs.writeFileSync(path.join(siteDir, 'heartbeat.json.tmp'), JSON.stringify(heartbeat(w.health(), Object.fromEntries(tips), at, Object.fromEntries(okAt), watches.length)) + '\n');
    fs.renameSync(path.join(siteDir, 'heartbeat.json.tmp'), path.join(siteDir, 'heartbeat.json'));
  } catch (e) { log(`heartbeat: ${(e as Error).message}`); }
  saveCheckpoint().catch((e) => log(`checkpoint: ${(e as Error).message}`));
}, 30_000);
async function stop(why: string) {
  stopping = true; clearInterval(healthTimer); clearInterval(feedTimer);
  await saveCheckpoint().catch((e) => log(`checkpoint: ${(e as Error).message}`));
  log(`stopped (${why}) at safe height ${w.health().safeHeight}, ${alertCount} alerts this run`);
  process.exit(0);
}
process.once('SIGTERM', () => void stop('SIGTERM'));
process.once('SIGINT', () => void stop('SIGINT'));
stopAfter(hours * 3600_000, () => void stop(`after ${hours} h`)); // plain setTimeout fires at once above ~596 h
await Promise.all(hosts.flatMap((h) => [mempoolAfterCatchUp(h), blockLoop(h)]));
