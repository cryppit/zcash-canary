// The watch page: reads the public feed and heartbeat from this site only, and filters on the device by the addresses
// in the URL fragment. Every node is built with textContent and setAttribute, never with HTML from the feed.
import { parseFragment, matching, fragmentFor, staleness, zecText, ago, explorerTx, explorerAddr, ruleOf, split, peakText, shareText, RULES, DEST_TEXT, STATUS_TEXT } from './watch-core.js';

const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; };
const short = (v, head = 8, tail = 4) => { const s = String(v ?? ''); return s.length > head + tail + 1 ? `${s.slice(0, head)}…${s.slice(-tail)}` : s; };
const num = (n) => Number(n).toLocaleString('en-US');
const MAX_SHOWN = 50;
let feed = null, feedError = null, beat = null;

function link(href, text, cls) {
  if (!href) return el('span', text, 'mono');
  const a = el('a', text, cls);
  a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
  return a;
}

function facts(rows) {
  const dl = el('dl', null, 'facts');
  for (const [k, v] of rows) { const dd = el('dd'); dd.append(...(Array.isArray(v) ? v : [v])); dl.append(el('dt', k), dd); }
  return dl;
}

function card(i, now) {
  const c = i._canary ?? {}, r = ruleOf(c.rule), sources = c.sources ?? [], txids = c.txids ?? [];
  const li = el('li', null, `card r-${String(c.rule).replace(/[^a-z_]/g, '')}`);
  const top = el('div', null, 'card-top');
  const when = el('span', ago(i.date_published, now), 'when');
  const t = Date.parse(i.date_published);
  if (Number.isFinite(t)) when.title = new Date(t).toUTCString();
  top.append(el('span', r.label, 'badge'), when);
  li.append(top);

  const amount = el('p', null, 'amount');
  amount.append(zecText(c.rule === 'escalation' && c.cumulativeZat ? c.cumulativeZat : c.amountZat ?? '0'), ' ', el('span', 'ZEC'));
  li.append(amount);

  const line = el('p', null, 'line');
  if (c.rule === 'deshield') line.append('left the shielded pools for new transparent addresses');
  else if (sources.length) {
    line.append(c.rule === 'escalation' ? 'running total from ' : 'from ', link(explorerAddr(sources[0]), short(sources[0])));
    if (sources.length > 1) line.append(` and ${sources.length - 1} more`);
    if (c.destination && DEST_TEXT[c.destination]) line.append(` to ${DEST_TEXT[c.destination]}`);
  } else line.append(i.title ?? '');
  li.append(line);

  const meta = [];
  if (c.rule === 'escalation' && c.band) meta.push(`crossed ${c.band}`);
  const peak = peakText(c.fractionOfPeak);
  if (peak) meta.push(peak);
  if (c.rule === 'whale_drain') { const share = shareText(c.shareBp); if (share) meta.push(share); if (c.history !== 'checked') meta.push('history not checked'); }
  meta.push(STATUS_TEXT[c.status] ?? String(c.status ?? ''));
  if (Number.isFinite(c.height)) meta.push(`block ${num(c.height)}`);
  if (c.caughtUp) meta.push('found late, after a restart');
  li.append(el('p', meta.filter(Boolean).join(' · '), 'meta'));

  const d = el('details');
  d.append(el('summary', 'Details'));
  const rows = [['What', i.title ?? '']];
  if (c.rule === 'escalation') rows.push(['This send', `${zecText(c.amountZat ?? '0')} ZEC`]);
  if (c.rule === 'whale_drain' && c.history === 'checked') rows.push(['History', c.shape === 'bunker' ? 'its first send ever' : 'had sent before; its last send was more than 0.01 ZEC']);
  if (sources.length) rows.push([sources.length === 1 ? 'From' : 'From (one wallet)', sources.map((s) => link(explorerAddr(s), s, 'mono'))]);
  if (txids.length) rows.push([txids.length === 1 ? 'Transaction' : `Transactions (${txids.length})`, txids.map((x) => link(explorerTx(x), short(x, 12, 8), 'mono'))]);
  if (c.receipt) rows.push(['Receipt', el('span', c.receipt, 'mono')]);
  d.append(facts(rows));
  li.append(d);
  return li;
}

function compact(i, now) {
  const c = i._canary ?? {};
  const li = el('li', null, 'card r-warning');
  const top = el('div', null, 'card-top');
  top.append(el('p', i.title ?? '', 'title'), el('span', ago(i.date_published, now), 'when')); // the title already names the rule
  li.append(top);
  const tx = (c.txids ?? [])[0];
  const meta = el('p', null, 'meta');
  meta.append(`${STATUS_TEXT[c.status] ?? c.status ?? ''}${Number.isFinite(c.height) ? ` · block ${num(c.height)}` : ''}`);
  if (tx) meta.append(' · ', link(explorerTx(tx), 'transaction'));
  li.append(meta);
  return li;
}

// One unreadable feed item becomes one plain line; it never blanks the rest of the list.
function safely(build, i, now) {
  try { return build(i, now); } catch { return el('li', 'One feed entry could not be read.', 'card muted small'); }
}

function render() {
  const now = Date.now();
  const { addresses, rejected, overLimit } = parseFragment(location.hash);
  if (document.activeElement !== $('addrs') || !addresses.length) $('addrs').value = addresses.join('\n');
  const problems = [...rejected.map((r) => `not a t1/t3 address: ${r.slice(0, 40)}`), ...(overLimit ? [`${overLimit} more than the 300-address limit were left out`] : [])];
  $('problems').hidden = !problems.length; $('problems').textContent = problems.join(' · ');
  $('bookmark').textContent = addresses.length ? `Bookmark this page to keep the list (${addresses.length} address${addresses.length === 1 ? '' : 'es'}).` : '';
  $('show-all').hidden = !addresses.length;

  if (!feed) {
    $('state').textContent = feedError ? `The feed could not be loaded (${feedError}). The page tries again every minute.` : 'Loading the feed…';
    return;
  }
  const pool = addresses.length ? matching(feed.items, addresses) : feed.items;
  const { big, warnings } = split(pool);
  $('list-title').textContent = addresses.length ? `Moves from your addresses (${big.length})` : 'Big moves';
  $('state').textContent = big.length ? '' : addresses.length ? 'No big moves from these addresses in the feed yet.' : 'No big moves in the feed yet. Quiet is normal.';
  $('items').replaceChildren(...big.slice(0, MAX_SHOWN).map((i) => safely(card, i, now)));
  $('warn-box').hidden = !warnings.length;
  $('warn-title').textContent = `Warnings (${warnings.length})`;
  $('warnings').replaceChildren(...warnings.slice(0, MAX_SHOWN).map((i) => safely(compact, i, now)));
}

function renderBeat() {
  const s = staleness(beat, Date.now());
  const down = !beat || s.down;
  $('status').className = `status ${down ? 'down' : s.stale ? 'behind' : 'live'}`;
  $('status-main').textContent = down ? 'Down' : s.stale ? 'Behind' : 'Live';
  if (down) { $('status-detail').textContent = 'No heartbeat from the watcher: it may be down, so alerts may be missing.'; $('status-detail').title = ''; return; }
  const parts = [`block ${num(beat.safeHeight)} checked`];
  if (Number.isFinite(beat.watching)) parts.push(`${num(beat.watching)} addresses watched`);
  parts.push(`updated ${ago(beat.at, Date.now())}`);
  $('status-detail').textContent = s.stale ? `${s.reasons.join(' ')} Alerts may be missing or late.` : parts.join(' · ');
  $('status-detail').title = new Date(Date.parse(beat.at)).toUTCString();
}

function renderRules() {
  $('rules').replaceChildren(...Object.entries(RULES).map(([k, r]) => {
    const row = el('div', null, `r-${k}`);
    row.append(el('dt', r.label), el('dd', r.line));
    return row;
  }));
}

$('apply').addEventListener('click', () => {
  const list = $('addrs').value.split(/[\s,]+/).filter(Boolean);
  location.hash = fragmentFor(list).slice(1);
});
$('clear').addEventListener('click', () => { $('addrs').value = ''; location.hash = ''; });
$('show-all').addEventListener('click', (e) => { e.preventDefault(); location.hash = ''; });

const getJson = (url) => fetch(url, { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
function load() {
  getJson('all.json').then((f) => { if (!Array.isArray(f?.items)) throw new Error('no item list'); feed = f; feedError = null; }).catch((e) => { feedError = e.message; }).finally(render);
  getJson('heartbeat.json').then((h) => { beat = h; }).catch(() => { beat = null; }).finally(renderBeat);
}
window.addEventListener('hashchange', render);
renderRules();
render();
load();
setInterval(load, 60_000);
