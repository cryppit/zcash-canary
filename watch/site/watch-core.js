// Pure helpers for the watch page (no DOM, no network): the address list lives only in the URL fragment, which the
// browser never sends to the server (RFC 3986 section 3.5).
const T_ADDR = /^t[13][1-9A-HJ-NP-Za-km-z]{33}$/;
export const MAX_ADDRESSES = 300;

export function parseFragment(hash) {
  const parts = decodeURIComponent(String(hash || '').replace(/^#/, '')).split(',').map((s) => s.trim()).filter(Boolean);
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
  return items.filter((i) => (i._canary?.sources ?? []).some((s) => set.has(s)));
}

export function fragmentFor(addresses) { return '#' + addresses.join(','); }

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
  const answered = (s) => typeof s?.okAt === 'string' && nowMs - Date.parse(s.okAt) <= o.serverSilentMs;
  const inStep = servers.filter((s) => Number.isFinite(s?.tip) && s.tip >= hb.chainTip - o.inStepBlocks && answered(s)).length;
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
  whale_drain: { label: 'Whale drain', big: true, line: 'One transaction, from one watched address holding 1,000 ZEC or more and with at most two outputs, moves 99.9% or more of its balance (or 89.9 to 90%: a thief leaving a tenth behind) to somewhere the address never paid before. Its history is read only then; an alert whose history could not be read is marked as not checked.' },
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
