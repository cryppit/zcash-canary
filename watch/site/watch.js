// The watch page: reads the public feed and heartbeat from this site only, and filters on the device by the addresses
// in the URL fragment. Every node is built with textContent and setAttribute, never with HTML from the feed. The numbers
// it draws come from watch-core.js (tested); this file only turns them into elements.
import { parseFragment, matching, fragmentFor, staleness, zecText, ago, explorerTx, explorerAddr, ruleOf, peakText, shareText, RULES, DEST_TEXT, STATUS_TEXT, stories, gauge, summary, serverRows, timeline, hhmm, dayLabel } from './watch-core.js';

const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; };
const SVG = 'http://www.w3.org/2000/svg';
const sv = (tag, attrs = {}, cls) => { const n = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); if (cls) n.setAttribute('class', cls); return n; };
const short = (v, head = 6, tail = 4) => { const s = String(v ?? ''); return s.length > head + tail + 1 ? `${s.slice(0, head)}…${s.slice(-tail)}` : s; };
const num = (n) => Number(n).toLocaleString('en-US');
const utc = (ms) => (Number.isFinite(ms) ? new Date(ms).toUTCString() : '');
const cls = (r) => String(r).replace(/[^a-z_]/g, '');
const MAX_SHOWN = 50;
const STEP_LINE = {
  first_move: (c) => (c.destination && DEST_TEXT[c.destination] ? `left for ${DEST_TEXT[c.destination]}` : 'left'),
  escalation: (c) => `running total crossed ${c.band ?? 'the next step'}`,
  drain: () => 'the address fell 90% or more of the way to zero within an hour',
  burst: (c) => `${(c.txids ?? []).length} sends in 15 minutes`,
  whale_drain: (c) => `moved ${shareText(c.shareBp) ?? 'nearly all of its balance'}`,
  deshield: () => 'left the shielded pools for new transparent addresses',
};
let scrollToFilter = false, feedAt = null, feed = null, feedError = null, beat = null, lastHeight = null, seen = null, newCount = 0, last = null;

function link(href, text, klass) {
  if (!href) return el('span', text, klass);
  const a = el('a', text, klass); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a;
}

// ---------- Live card and header pill ----------
function renderBeat() {
  const now = Date.now(), s = staleness(beat, now), down = !beat || s.down;
  const state = down ? 'down' : s.stale ? 'behind' : 'live';
  $('pill').className = `pill ${state}`; $('pill-text').textContent = state === 'live' ? 'Live' : state === 'behind' ? 'Behind' : 'Down';
  $('live-state').className = `state ${state}`; $('live-state').textContent = state;
  if (down) {
    $('block').textContent = '–'; $('block-ago').textContent = 'No heartbeat from the watcher: it may be down, so alerts may be missing.';
    $('servers').replaceChildren(); $('watching').textContent = '–'; return;
  }
  if (lastHeight !== null && beat.safeHeight > lastHeight) { const b = $('block'); b.classList.remove('tick'); void b.offsetWidth; b.classList.add('tick'); }
  lastHeight = beat.safeHeight;
  $('block').textContent = num(beat.safeHeight);
  $('block-ago').textContent = s.stale ? `${s.reasons.join(' ')} Alerts may be missing or late.` : `checked ${ago(beat.at, now)} · chain tip ${num(beat.chainTip)}`;
  $('block-ago').title = utc(Date.parse(beat.at));
  $('watching').textContent = Number.isFinite(beat.watching) ? num(beat.watching) : '–';
  $('servers').replaceChildren(...serverRows(beat, now).map((r) => {
    const row = el('div', null, `srv${r.ok ? ' ok' : ''}`);
    row.append(el('span', null, 'd'), el('span', r.name), el('span', r.ok ? `in step · ${num(r.tip)}` : 'not in step', 'h'));
    return row;
  }));
}
function tickAgo() { // restates heartbeat.at each second; it never invents progress
  if (!beat || staleness(beat, Date.now()).stale) return;
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(beat.at)) / 1000));
  $('block-ago').textContent = `checked ${s < 60 ? `${s} s` : `${Math.floor(s / 60)} min`} ago · chain tip ${num(beat.chainTip)}`;
}

// ---------- Timeline ----------
function renderTimeline(list, warnings, now) {
  const w = Math.max(320, Math.round($('timeline').clientWidth - 12)); // drawn at the real width, so text stays readable on phones
  const t = timeline(list, warnings, now, { width: w, height: w < 600 ? 220 : 250 });
  const svg = sv('svg', { viewBox: `0 0 ${t.width} ${t.height}`, role: 'presentation' });
  const text = (attrs, s, klass) => { const n = sv('text', attrs, klass); n.textContent = s; return n; };
  for (const g of t.yGrid) svg.append(sv('line', { x1: t.left, x2: t.right, y1: g.y, y2: g.y }, 'tl-grid'), text({ x: t.left - 8, y: g.y + 4, 'text-anchor': 'end' }, g.label, 'tl-axis'));
  for (const g of t.grid) svg.append(sv('line', { x1: g.x, x2: g.x, y1: t.top - 6, y2: t.baseY + 6 }, 'tl-grid'), text({ x: g.x, y: t.height - 12, 'text-anchor': 'middle' }, g.label, 'tl-axis'));
  svg.append(sv('line', { x1: t.left, x2: t.right, y1: t.baseY, y2: t.baseY }, 'tl-base'));
  for (const sx of t.signals) svg.append(sv('rect', { x: sx - 1, y: t.baseY - 7, width: 2, height: 7, rx: 1 }, 'tl-w'));
  svg.append(sv('line', { x1: t.nowX, x2: t.nowX, y1: t.top - 10, y2: t.baseY }, 'tl-now'));
  svg.append(text({ x: t.nowX - 6, y: t.top - 8, 'text-anchor': 'end' }, beat && !staleness(beat, now).stale ? `now · block ${num(beat.safeHeight)}` : 'now', 'tl-now-label'));
  for (const b of t.bubbles) {
    const g = sv('g', { tabindex: 0, role: 'button', 'aria-label': `${zecText(b.story.amountZat)} ZEC, ${ruleOf(b.rule).label}, ${hhmm(b.story.start)} UTC` }, 'tl-b');
    g.append(sv('circle', { cx: b.cx, cy: b.cy, r: b.r + 7 }, `halo f-${cls(b.rule)}`), sv('circle', { cx: b.cx, cy: b.cy, r: b.r }, `core f-${cls(b.rule)}`));
    if (b.label) g.append(text({ x: b.cx + b.r + 6, y: b.cy + 4 }, b.label));
    g.addEventListener('mousemove', (e) => tip(e, b.story)); g.addEventListener('mouseleave', hideTip);
    g.addEventListener('focus', (e) => tip(e, b.story)); g.addEventListener('blur', hideTip);
    g.addEventListener('click', () => jump(b.story.key));
    g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); jump(b.story.key); } });
    svg.append(g);
  }
  $('timeline').replaceChildren(svg);
  $('tl-range').textContent = `${dayLabel(t.t0)} ${hhmm(t.t0)} – now, UTC · higher means bigger`;
  $('legend').replaceChildren(...[['first_move', 'First move'], ['drain', 'Drain'], ['escalation', 'Running total'], ['burst', 'Burst'], ['deshield', 'Deshield'], ['whale_drain', 'Whale drain'], ['warning', 'Small signal (tick)']]
    .map(([k, l]) => el('span', l, `c-${k}`)));
}
function tip(e, s) {
  const t = $('tip'); t.hidden = false;
  t.replaceChildren(el('b', `${zecText(s.amountZat)} ZEC`),
    el('div', s.top === 'deshield' ? 'left the shielded pools' : `from ${short(s.sources[0] ?? '', 8, 4)}${s.sources.length > 1 ? ` +${s.sources.length - 1}` : ''}`),
    el('div', `${s.steps.map((x) => ruleOf(x._canary?.rule).label).join(' → ')} · ${hhmm(s.start)} UTC`, 'muted'));
  const r = e.currentTarget?.getBoundingClientRect?.();
  const px = e.clientX || r?.right || 0, py = e.clientY || r?.top || 0;
  t.style.left = `${Math.max(8, Math.min(px + 14, innerWidth - 290))}px`; t.style.top = `${Math.max(8, Math.min(py + 14, innerHeight - t.offsetHeight - 8))}px`;
}
function hideTip() { $('tip').hidden = true; }
function jump(key) {
  const n = [...document.querySelectorAll('.story')].find((x) => x.dataset.key === key); if (!n) return;
  n.scrollIntoView({ behavior: 'smooth', block: 'center' }); n.classList.remove('fresh'); void n.offsetWidth; n.classList.add('fresh');
  hideTip();
}

// ---------- Summary tiles ----------
function renderStats(list, warnings) {
  const s = summary(list, warnings);
  const tile = (v, unit, l) => { const d = el('div', null, 'stat'), vv = el('div', v, 'v'); if (unit) vv.append(el('small', unit)); d.append(vv, el('div', l, 'l')); return d; };
  $('stats').replaceChildren(
    tile(num(s.moves), null, s.moves === 1 ? 'big move' : 'big moves'),
    tile(s.largest ? zecText(s.largest.amountZat) : '–', s.largest ? 'ZEC' : null, 'largest incident'),
    tile(num(s.wallets), null, `wallet${s.wallets === 1 ? '' : 's'} with a big move`),
    tile(num(s.signals), null, 'small signals (folded below)'));
}

// ---------- Stories ----------
function story(s, now) {
  const li = el('li', null, `story c-${cls(s.top)}`); li.dataset.key = s.key;
  const top = el('div', null, 's-top'), chips = el('div', null, 'chips');
  for (const r of new Set(s.steps.map((x) => x._canary?.rule))) chips.append(el('span', ruleOf(r).label, `chip c-${cls(r)}`));
  const lastStep = s.steps[s.steps.length - 1];
  const when = el('span', ago(lastStep.date_published, now), 'when'); when.title = utc(s.end);
  top.append(chips, when); li.append(top);

  const main = el('div', null, 's-main'), left = el('div');
  const amount = el('p', null, 'amount'); amount.append(zecText(s.amountZat), el('span', 'ZEC')); left.append(amount);
  const route = el('div', null, 'route');
  if (s.top === 'deshield') route.append(el('span', 'Shielded pools', 'dest'), el('span', '→', 'arrow'), el('span', 'new transparent addresses', 'dest'));
  else if (s.sources.length) {
    const a = el('span', null, 'addr'); a.append(link(explorerAddr(s.sources[0]), short(s.sources[0], 8, 6)));
    const copy = el('button', 'copy', 'copy'); copy.type = 'button'; copy.setAttribute('aria-label', `Copy address ${s.sources[0]}`);
    copy.addEventListener('click', () => navigator.clipboard?.writeText(s.sources[0]).then(() => { copy.textContent = 'copied'; setTimeout(() => { copy.textContent = 'copy'; }, 1400); }, () => {}));
    a.append(copy); route.append(a);
    if (s.sources.length > 1) route.append(el('span', `+${s.sources.length - 1} more that spent together`, 'muted small'));
    route.append(el('span', '→', 'arrow'), el('span', DEST_TEXT[s.first?.destination] ?? 'out', 'dest'));
  } else route.append(el('span', lastStep.title ?? '', 'dest'));
  left.append(route); main.append(left);
  const g = gauge(s);
  if (g) {
    const box = el('div', null, 'gauge'), bar = el('div', null, 'bar'), fill = el('i');
    bar.append(fill); box.append(el('div', g.text, 'g-v'), el('div', g.label, 'g-l'), bar);
    fill.style.width = `${g.fraction * 100}%`;
    main.append(box);
  }
  li.append(main);

  if (s.steps.length > 1) {
    const steps = el('ol', null, 'steps');
    for (const x of s.steps) {
      const c = x._canary ?? {}, row = el('li', null, `step c-${cls(c.rule)}`), body = el('div');
      const amt = c.rule === 'drain' ? '' : `${zecText(c.rule === 'escalation' && c.cumulativeZat ? c.cumulativeZat : c.amountZat ?? '0')} ZEC `;
      body.append(el('b', ruleOf(c.rule).label), ' ', el('span', `${amt}${(STEP_LINE[c.rule] ?? (() => ''))(c)}`, 'm'));
      const extra = [x === s.steps[0] ? peakText(c.fractionOfPeak) : null, STATUS_TEXT[c.status], c.caughtUp ? 'found late, after a restart' : null].filter(Boolean).join(' · ');
      if (extra) body.append(el('div', extra, 'm small'));
      const t = el('span', hhmm(Date.parse(x.date_published)), 't'); t.title = utc(Date.parse(x.date_published));
      row.append(t, el('span', null, 'dot'), body); steps.append(row);
    }
    li.append(steps);
  }

  const foot = el('div', null, 's-foot'), c0 = s.first ?? {};
  if (s.steps.length === 1) {
    if (Number.isFinite(s.start)) foot.append(el('span', `${hhmm(s.start)} UTC`));
    if (STATUS_TEXT[c0.status]) foot.append(el('span', STATUS_TEXT[c0.status]));
    if (c0.caughtUp) foot.append(el('span', 'found late, after a restart'));
  }
  const whale = s.steps.map((x) => x._canary ?? {}).find((c) => c.rule === 'whale_drain');
  if (whale) foot.append(el('span', whale.history !== 'checked' ? 'history not checked' : whale.shape === 'bunker' ? 'its first send ever' : 'had sent before; never paid this address'));
  if (Number.isFinite(c0.height)) foot.append(el('span', `block ${num(c0.height)}`));
  s.txids.slice(0, 3).forEach((t, i) => foot.append(link(explorerTx(t), s.txids.length > 1 ? `transaction ${i + 1}` : 'transaction')));
  if (s.txids.length > 3) foot.append(el('span', `+${s.txids.length - 3} more in the feed`));
  const rc = String(c0.receipt ?? ''); if (rc) { const r = el('span', `receipt ${rc.slice(0, 10)}…`, 'mono'); r.title = rc; foot.append(r); }
  if (s.sources.length) {
    const f = el('button', 'Follow this wallet', 'follow'); f.type = 'button';
    f.addEventListener('click', () => {
      const { addresses } = parseFragment(location.hash), next = fragmentFor([...new Set([...addresses, ...s.sources])]);
      if (next === fragmentFor(addresses) && addresses.length) { $('list-title').scrollIntoView({ behavior: 'smooth', block: 'start' }); return; } // already followed: no hashchange will come
      scrollToFilter = true; location.hash = next.slice(1);
    });
    foot.append(f);
  }
  li.append(foot);
  return li;
}
function mini(i, now) {
  const c = i._canary ?? {}, li = el('li'), x = el('span', null, 'x');
  x.append(c.reason === 'lookalike' ? 'dust from a lookalike address to ' : 'to a new address from ', link(explorerAddr(c.sources?.[0]), short(c.sources?.[0], 8, 4)));
  const tx = (c.txids ?? [])[0]; if (tx) x.append(' · ', link(explorerTx(tx), 'transaction'));
  const when = el('span', ago(i.date_published, now), 'when'); when.title = utc(Date.parse(i.date_published));
  li.append(el('span', zecText(c.amountZat ?? '0'), 'a'), x, when);
  return li;
}
// One unreadable entry becomes one plain line; it never blanks the rest of the list.
const safely = (f, i, now) => { try { return f(i, now); } catch { return el('li', 'One feed entry could not be read.', 'muted small'); } };

function render() {
  const now = Date.now();
  const { addresses, rejected, overLimit } = parseFragment(location.hash);
  if (document.activeElement !== $('addrs')) $('addrs').value = addresses.join('\n'); // never wipe what someone is typing
  const problems = [...rejected.map((r) => `not a t1/t3 address: ${r.slice(0, 40)}`), ...(overLimit ? [`${overLimit} more than the 300-address limit were left out`] : [])];
  $('problems').hidden = !problems.length; $('problems').textContent = problems.join(' · ');
  $('bookmark').textContent = addresses.length ? `Bookmark this page to keep the list (${addresses.length} address${addresses.length === 1 ? '' : 'es'}).` : '';
  $('show-all').hidden = !addresses.length;
  if (!feed) { $('state').textContent = feedError ? `The feed could not be loaded (${feedError}). The page tries again every minute.` : 'Loading the feed…'; return; }

  const pool = addresses.length ? matching(feed.items, addresses) : feed.items;
  const list = stories(pool), warnings = pool.filter((i) => i && typeof i === 'object' && i._canary && !ruleOf(i._canary.rule).big);
  // "New" means a big alert this page has not seen in any earlier copy of the feed, whatever the filter showed then;
  // a new step (a drain on an open incident) counts too.
  const bigIds = feed.items.filter((i) => i && typeof i === 'object' && i._canary && ruleOf(i._canary.rule).big).map((i) => String(i.id));
  const fresh = seen ? new Set(list.filter((s) => s.steps.some((x) => !seen.has(String(x.id)))).map((s) => s.key)) : new Set();
  if (fresh.size && document.hidden) { newCount += fresh.size; document.title = `(${newCount}) Zcash Canary Watch`; }
  seen = new Set([...(seen ?? []), ...bigIds]);
  last = { list, warnings };

  renderTimeline(list, warnings, now);
  renderStats(list, warnings);
  $('list-title').textContent = addresses.length ? `Your wallets (${list.length})` : 'Incidents';
  const notes = [];
  if (feedError) notes.push(`The feed could not be refreshed (${feedError}). Showing the copy loaded at ${hhmm(feedAt)} UTC; the page tries again every minute.`);
  if (!list.length) notes.push(addresses.length ? 'No big moves from these addresses in the feed yet.' : 'No big moves in the feed yet. Quiet is normal.');
  if (list.length > MAX_SHOWN) notes.push(`Showing the newest ${MAX_SHOWN} of ${list.length}; the full list is in the JSON feed.`);
  $('state').textContent = notes.join(' ');
  $('items').replaceChildren(...list.slice(0, MAX_SHOWN).map((s) => { const n = safely(story, s, now); if (fresh.has(s.key)) n.classList.add('fresh'); return n; }));
  $('warn-box').hidden = !warnings.length;
  $('warn-title').textContent = warnings.length > MAX_SHOWN ? `Small signals (${warnings.length}, newest ${MAX_SHOWN} shown)` : `Small signals (${warnings.length})`;
  $('warnings').replaceChildren(...warnings.slice(0, MAX_SHOWN).map((i) => safely(mini, i, now)));
  if (scrollToFilter) { scrollToFilter = false; $('list-title').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
}

function renderRules() {
  $('rules').replaceChildren(...Object.entries(RULES).map(([k, r]) => { const row = el('div', null, `c-${k}`); row.append(el('dt', r.label), el('dd', r.line)); return row; }));
}

$('apply').addEventListener('click', () => { location.hash = fragmentFor($('addrs').value.split(/[\s,]+/).filter(Boolean)).slice(1); });
$('clear').addEventListener('click', () => { $('addrs').value = ''; location.hash = ''; });
$('show-all').addEventListener('click', (e) => { e.preventDefault(); location.hash = ''; });
document.addEventListener('visibilitychange', () => { if (!document.hidden) { newCount = 0; document.title = 'Zcash Canary Watch'; } });

const getJson = (url) => fetch(url, { cache: 'no-store', ...(AbortSignal.timeout ? { signal: AbortSignal.timeout(20_000) } : {}) }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
function loadFeed() { getJson('all.json').then((f) => { if (!Array.isArray(f?.items)) throw new Error('no item list'); feed = f; feedAt = Date.now(); feedError = null; }).catch((e) => { feedError = e.name === 'TimeoutError' ? 'no answer in 20 s' : e.message; }).finally(render); }
function loadBeat() {
  getJson('heartbeat.json').then((h) => { beat = h; }).catch(() => { beat = null; })
    .finally(() => { renderBeat(); if (last) renderTimeline(last.list, last.warnings, Date.now()); });
}
addEventListener('hashchange', render);
let resizeTimer = 0;
addEventListener('resize', () => { hideTip(); clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (last) renderTimeline(last.list, last.warnings, Date.now()); }, 150); });
addEventListener('scroll', hideTip, { passive: true });
renderRules(); render(); loadFeed(); loadBeat();
setInterval(loadFeed, 60_000); setInterval(loadBeat, 25_000); setInterval(tickAgo, 1000);
