// Pure helpers for the watch page (no DOM, no network): the address list lives only in the URL fragment, which the
// browser never sends to the server (RFC 3986 section 3.5).
const T_ADDR = /^t[13][1-9A-HJ-NP-Za-km-z]{33}$/;
export const MAX_ADDRESSES = 300;

export function parseFragment(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  let text;
  try { text = decodeURIComponent(raw); } catch { return { addresses: [], rejected: [raw.slice(0, 60)], overLimit: 0 }; } // a stray % must not stop the page
  const parts = text.split(',').map((s) => s.trim()).filter(Boolean);
  const addresses = [], rejected = [];
  let overLimit = 0;
  for (const p of parts) {
    if (!T_ADDR.test(p)) { rejected.push(p); continue; }
    if (addresses.includes(p)) continue;
    if (addresses.length >= MAX_ADDRESSES) { overLimit++; continue; }
    addresses.push(p);
  }
  return { addresses, rejected, overLimit };
}

export function matching(items, addresses) {
  const set = new Set(addresses);
  return items.filter((i) => i && typeof i === 'object' && (i._canary?.sources ?? []).some((s) => set.has(s)));
}

export function fragmentFor(addresses) { return '#' + addresses.join(','); }

/** One server is in step when its tip is within inStepBlocks of the chain and it answered in the last serverSilentMs. */
function serverInStep(s, chainTip, nowMs, o = { inStepBlocks: 3, serverSilentMs: 120_000 }) {
  return Number.isFinite(s?.tip) && s.tip >= chainTip - o.inStepBlocks && typeof s?.okAt === 'string' && nowMs - Date.parse(s.okAt) <= o.serverSilentMs;
}

// Is the watcher behind or down? Quiet feeds are normal; a stale heartbeat is not. 12 blocks = 5 minutes at 25 s.
// A server counts as in step only if it answered in the last 2 minutes and its tip is within 3 blocks of the chain.
export function staleness(hb, nowMs, o = { maxAgeMs: 5 * 60_000, maxLagBlocks: 12, inStepBlocks: 3, serverSilentMs: 120_000 }) {
  const ok = hb && typeof hb.at === 'string' && Number.isFinite(Date.parse(hb.at)) && Number.isFinite(hb.safeHeight)
    && Number.isFinite(hb.chainTip) && hb.servers && typeof hb.servers === 'object';
  if (!ok) return { stale: true, down: true, reasons: ['No heartbeat from the watcher: it may be down.'] };
  const reasons = [];
  const age = nowMs - Date.parse(hb.at);
  if (age > o.maxAgeMs) reasons.push(`The watcher last reported ${Math.floor(age / 60_000)} minutes ago.`);
  const lag = hb.chainTip - hb.safeHeight;
  if (lag > o.maxLagBlocks) reasons.push(`The watcher is ${lag} blocks behind the chain.`);
  const servers = Object.values(hb.servers);
  const inStep = servers.filter((s) => serverInStep(s, hb.chainTip, nowMs, o)).length;
  if (inStep < 2) reasons.push(`Only ${inStep} of ${servers.length} servers ${inStep === 1 ? 'is' : 'are'} in step with the chain: new blocks cannot be confirmed.`);
  return { stale: reasons.length > 0, down: false, reasons };
}

// Display helpers: pure, so they are tested without a browser. Amounts stay in BigInt (zat strings), never floats.
export function zecText(amountZat) {
  if (typeof amountZat !== 'string' || !/^\d+$/.test(amountZat)) return '?'; // never throw on one bad row
  const cents = (BigInt(amountZat) + 500_000n) / 1_000_000n;
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${whole}.${(cents % 100n).toString().padStart(2, '0')}`;
}

export function ago(iso, nowMs) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.floor((nowMs - t) / 1000);
  if (s < 60) return 'just now'; // includes a clock running ahead of ours
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86_400)} d ago`;
}

const TXID = /^[0-9a-f]{64}$/;
const T_ADDR_ANY = /^t[13][1-9A-HJ-NP-Za-km-z]{33}$/;
export const explorerTx = (txid) => (TXID.test(String(txid)) ? `https://blockchair.com/zcash/transaction/${txid}` : null);
export const explorerAddr = (a) => (T_ADDR_ANY.test(String(a)) ? `https://blockchair.com/zcash/address/${a}` : null);

// One line per rule, facts only (matches src/engine.ts DEFAULTS: 25 s blocks, 144 blocks = 1 h, 36 blocks = 15 min).
export const RULES = {
  first_move: { label: 'First move', big: true, line: '1,000 ZEC or more leaves a watched address within a day, and it is at least a quarter of its 30-day peak, at least ten times its usual daily outflow, or goes to a new address, the shielded pool or an address it tested earlier (for a wallet that sends on most days, only when the move is at least its usual day\u2019s outflow).' },
  escalation: { label: 'Running total', big: true, line: 'After a first move, the running total crosses the next step: 10,000 or 100,000 ZEC, or 25, 50 or 90% of the 30-day peak.' },
  drain: { label: 'Drain', big: true, line: 'After a first move, the address falls 90% of the way to zero within an hour, by at least 1,000 ZEC.' },
  burst: { label: 'Burst', big: true, line: 'Far more sends of 5 ZEC or more than usual in 15 minutes: at least 5, ten times the address\u2019s normal rate, and 1,000 ZEC or more in total.' },
  deshield: { label: 'Deshield', big: true, line: '1,000 ZEC or more leaves the shielded pools in one transaction and lands on new transparent addresses.' },
  whale_drain: { label: 'Whale drain', big: true, line: 'One transaction, from one watched address holding 1,000 ZEC or more and with at most two outputs, moves 99.9% or more of its balance (or 89.9 to 90%: a tenth left behind, a split seen in past incidents) to somewhere the address never paid before. Its history is read only then; an alert whose history could not be read is marked as not checked.' },
  warning: { label: 'Warning', big: false, line: 'Small signals that never raise anything by themselves: under 5 ZEC sent to a new address (not listed once a wallet has made 10 such sends in a day), or dust from an address that looks like one the wallet paid.' },
};
export const ruleOf = (rule) => (typeof rule === 'string' && Object.hasOwn(RULES, rule) ? RULES[rule]
  : { label: typeof rule === 'string' && rule ? rule : 'unknown rule', big: true, line: '' });

// A whale drain's share of the balance before, in basis points rounded down (8,999: 89.99%).
export const shareText = (bp) => (Number.isInteger(bp) && bp >= 0 ? `${Math.floor(bp / 100)}.${String(bp % 100).padStart(2, '0')}% of its balance` : null);

// The engine writes 0 when a wallet's 30-day peak is unknown; a real alert is never 0% of a known peak.
export const peakText = (f) => (typeof f === 'number' && Number.isFinite(f) && f > 0 ? `${Math.round(f * 100)}% of 30-day peak` : null);

export function split(items) {
  const big = [], warnings = [];
  for (const i of items) (ruleOf(i._canary?.rule).big ? big : warnings).push(i);
  return { big, warnings };
}

export const DEST_TEXT = { fresh: 'a new address', shielded: 'the shielded pool', probed: 'an address it tested earlier', known: 'a known address' };
export const STATUS_TEXT = { mempool: 'seen in the mempool', confirmed: 'confirmed', dropped: 'dropped (never mined)' };

// ---------- The redesigned page (Jan 2027): stories, gauge, summary, server rows, timeline ----------
const safeZat = (z) => (typeof z === 'string' && /^\d+$/.test(z) ? z : '0');
const big = (z) => BigInt(safeZat(z));
const timeOf = (i) => { const t = Date.parse(i?.date_published); return Number.isFinite(t) ? t : Number.NaN; };
const SEVERITY = ['first_move', 'escalation', 'burst', 'drain', 'whale_drain'];
const STEP_ORDER = { first_move: 0, deshield: 0, escalation: 1, burst: 1, drain: 2, whale_drain: 3 };

export function hhmm(ms) { return Number.isFinite(ms) ? new Date(ms).toISOString().slice(11, 16) : ''; }
export function dayLabel(ms) { return Number.isFinite(ms) ? new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }) : ''; }

/** Big alerts grouped into stories: one per incident (first move, running totals, drain), one per other big alert.
 *  Newest activity first. Warnings are not stories. A bad row never throws: its amount counts as 0. */
export function stories(items) {
  // Rows join when they share an incident id or a transaction: a whale drain carries no incident id but moves the same
  // coins as the first move and drain on its transaction, so it belongs on the same card.
  const rows = (Array.isArray(items) ? items : []).filter((i) => i && typeof i === 'object' && i._canary && typeof i._canary === 'object' && ruleOf(i._canary.rule).big);
  const parent = rows.map((_, n) => n);
  const find = (n) => { while (parent[n] !== n) n = parent[n] = parent[parent[n]]; return n; };
  const join = (a, b) => { const [x, y] = [find(a), find(b)]; if (x !== y) parent[Math.max(x, y)] = Math.min(x, y); };
  const seenKey = new Map();
  rows.forEach((i, n) => {
    const c = i._canary;
    for (const k of [c.incident ? `i:${c.incident}` : null, ...(Array.isArray(c.txids) ? c.txids.map((t) => `t:${t}`) : [])]) {
      if (!k) continue;
      if (seenKey.has(k)) join(n, seenKey.get(k)); else seenKey.set(k, n);
    }
  });
  const by = new Map();
  rows.forEach((i, n) => { const r = find(n); if (!by.has(r)) by.set(r, { steps: [] }); by.get(r).steps.push(i); });
  for (const [r, g] of by) { const inc = g.steps.map((x) => x._canary.incident).find(Boolean); g.key = String(inc || g.steps[0].id || `row-${r}`); }
  const rank = (t) => (Number.isFinite(t) ? t : -Infinity);
  const out = [...by.values()].map((s) => {
    s.steps.sort((a, b) => rank(timeOf(a)) - rank(timeOf(b)) || (STEP_ORDER[a._canary?.rule] ?? 9) - (STEP_ORDER[b._canary?.rule] ?? 9));
    const cs = s.steps.map((x) => x._canary ?? {}), rules = cs.map((c) => c.rule);
    const times = s.steps.map(timeOf).filter(Number.isFinite);
    const amounts = cs.map((c) => (c.rule === 'escalation' && c.cumulativeZat ? c.cumulativeZat : c.amountZat)).filter((z) => typeof z === 'string' && /^\d+$/.test(z));
    const peaks = cs.map((c) => c.fractionOfPeak).filter((f) => typeof f === 'number' && Number.isFinite(f) && f > 0);
    return {
      key: s.key, steps: s.steps, first: cs[0],
      top: SEVERITY.filter((r) => rules.includes(r)).pop() ?? rules[0], // a deshield is never part of an incident
      start: times.length ? Math.min(...times) : Number.NaN, end: times.length ? Math.max(...times) : Number.NaN,
      amountZat: amounts.length ? amounts.reduce((m, z) => (BigInt(z) > BigInt(m) ? z : m)) : null, // null shows as "?"
      sources: [...new Set(cs.flatMap((c) => (Array.isArray(c.sources) ? c.sources : [])))],
      txids: [...new Set(cs.flatMap((c) => (Array.isArray(c.txids) ? c.txids : [])))],
      peak: peaks.length ? Math.max(...peaks) : 0,
    };
  });
  return out.sort((a, b) => rank(b.end) - rank(a.end));
}

/** The bar on a story: a whale drain's share of its balance, else the share of the 30-day peak; null when unknown.
 *  Text rounds down to 0.1% (like the rule); the bar's fraction is capped at 1. */
export function gauge(story) {
  const w = story?.steps?.map((x) => x._canary ?? {}).find((c) => c.rule === 'whale_drain' && Number.isInteger(c.shareBp) && c.shareBp >= 0);
  if (w) return { fraction: Math.min(1, w.shareBp / 10_000), text: `${(Math.floor(w.shareBp / 10) / 10).toFixed(1)}%`, label: 'of its balance' };
  const f = story?.peak;
  if (!(typeof f === 'number' && Number.isFinite(f) && f > 0)) return null;
  return { fraction: Math.min(1, f), text: `${(Math.floor(f * 1000 + 1e-9) / 10).toFixed(1)}%`, label: 'of its 30-day peak' };
}

/** The four tiles. Amounts are never summed: a first move and its drain are the same coins. */
export function summary(list, warnings) {
  const largest = list.reduce((m, s) => (!m || big(s.amountZat) > big(m.amountZat) ? s : m), null);
  const wallets = new Set(list.filter((s) => s.top !== 'deshield').map((s) => s.first?.cluster ?? s.sources[0]).filter(Boolean)).size;
  return { moves: list.length, wallets, signals: warnings.length, largest };
}

/** One row per light-wallet server in the heartbeat, with the same "in step" rule as staleness(). */
export function serverRows(hb, nowMs) {
  if (!hb || typeof hb.servers !== 'object' || !hb.servers) return [];
  return Object.entries(hb.servers).map(([name, v]) => ({
    name: name.replace(/:443$/, ''), ok: serverInStep(v, hb.chainTip, nowMs), tip: Number.isFinite(v?.tip) ? v.tip : null,
  }));
}

const zecFloat = (z) => Number(big(z) / 1_000_000n) / 100; // geometry only; every number shown uses zecText

/** The timeline's geometry in a 1000 x 250 box: time left to right (24 h to 7 days, ending now), size bottom to top on a
 *  log scale from 1,000 ZEC, one bubble per story (largest first, so smaller ones draw on top), a tick per small signal. */
export function timeline(list, warnings, nowMs, o = { width: 1000, height: 250 }) {
  const W = o.width, H = o.height, left = 52, right = W - 18, top = 22, baseY = H - 42;
  const times = [...list.map((s) => s.start), ...warnings.map(timeOf)].filter(Number.isFinite);
  const t0 = Math.max(Math.min(nowMs - 24 * 3600e3, ...times), nowMs - 7 * 86400e3) - 3600e3, t1 = nowMs;
  const x = (t) => left + ((Math.min(t, t1) - t0) / (t1 - t0)) * (right - left);
  const lo = 3, hi = Math.max(5, ...list.map((s) => Math.log10(Math.max(1000, zecFloat(s.amountZat) * 1.3))));
  const y = (z) => top + (1 - (Math.log10(Math.max(1000, z)) - lo) / (hi - lo)) * (baseY - 18 - top);
  const yGrid = [1000, 10_000, 100_000, 1_000_000].filter((z) => Math.log10(z) <= hi).map((z) => ({ y: y(z), label: z >= 1e6 ? '1M' : `${z / 1000}k` }));
  const stepH = t1 - t0 > 3 * 86400e3 ? 24 : t1 - t0 > 36 * 3600e3 ? 12 : 6, step = stepH * 3600e3;
  const grid = [];
  for (let t = Math.ceil(t0 / step) * step; t < t1 - 1800e3; t += step) grid.push({ x: x(t), label: new Date(t).getUTCHours() === 0 ? dayLabel(t) : hhmm(t) });
  const signals = warnings.map(timeOf).filter((t) => Number.isFinite(t) && t >= t0).map(x);
  const drawn = list.filter((s) => Number.isFinite(s.start) && s.start >= t0).sort((a, b) => zecFloat(b.amountZat) - zecFloat(a.amountZat));
  const zmax = Math.max(1, ...drawn.map((s) => zecFloat(s.amountZat)));
  const bubbles = drawn.map((s) => ({ key: s.key, rule: s.top, cx: x(s.start), cy: y(zecFloat(s.amountZat)), r: 5 + 19 * Math.sqrt(zecFloat(s.amountZat) / zmax), story: s }));
  const boxes = [];
  for (const b of bubbles.slice(0, 4)) {
    const text = zecText(b.story.amountZat), lx = b.cx + b.r + 6, w = 7 * text.length;
    const hitsLabel = boxes.some((q) => lx < q.x + q.w && lx + w > q.x && Math.abs(b.cy - q.y) < 16);
    const hitsBubble = bubbles.some((c) => c !== b && Math.hypot(c.cx - Math.min(Math.max(c.cx, lx), lx + w), c.cy - b.cy) < c.r + 2);
    if (!hitsLabel && !hitsBubble && lx + w <= right) { boxes.push({ x: lx, y: b.cy, w }); b.label = text; }
  }
  return { t0, t1, left, right, top, baseY, width: W, height: H, x, y, yGrid, grid, signals, bubbles, nowX: x(t1) };
}
