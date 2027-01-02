// The redesigned watch page: incidents as stories, the timeline's geometry, the summary tiles and the server rows.
// All pure (watch-core.js), so the numbers the page draws are checked here without a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stories as storiesJs, gauge, summary as summaryJs, serverRows, timeline, hhmm } from '../site/watch-core.js';

const stories = (items: any[]): any[] => storiesJs(items);
const summary = (s: any[], w: any[]): any => summaryJs(s, w);
const gaugeOf = (s: any): any => gauge(s);

const A = 't1MYTMeWnm791LjZBAF9hxRLuT8VUssgWbH', B = 't1dKua18UuVndoHsQYQK9RMPfR6LhN1sJ9n', C = 't1UizKq3sj6cvLZP6DctMj6dxtFqvGNdd7f';
const TX = (n: number) => n.toString(16).padStart(64, '0');
// Each row gets its own transaction unless a test says otherwise: rows that share one are the same coins and join.
const ownTx = (id: string) => Buffer.from(id).toString('hex').padStart(64, '0');
const item = (id: string, at: string, c: Record<string, unknown>): any => ({ id, date_published: at, _canary: { status: 'confirmed', sources: [], txids: [ownTx(id)], ...c } });

// Shapes taken from the live shadow feed of 1–2 Jan 2027 (addresses and amounts as published).
const feed = [
  item('w1', '2027-01-02T10:38:00Z', { rule: 'warning', amountZat: '21673700', sources: [A] }),
  item('d2', '2027-01-02T07:59:00Z', { rule: 'deshield', amountZat: '211599002000', cluster: 'shielded-pools' }), // as the engine writes it
  item('dr', '2027-01-02T07:13:00Z', { rule: 'drain', amountZat: '1373226641920', sources: [A], incident: 'inc-A', fractionOfPeak: 0.8522 }),
  item('fm', '2027-01-02T07:13:00Z', { rule: 'first_move', amountZat: '1373226641920', sources: [A], incident: 'inc-A', fractionOfPeak: 0.8522, destination: 'shielded' }),
  item('es', '2027-01-01T14:33:00Z', { rule: 'escalation', amountZat: '199999530000', cumulativeZat: '412062355000', sources: [B], incident: 'inc-B', fractionOfPeak: 0.5413, band: '50%', txids: [TX(7)] }),
  item('fb', '2027-01-01T14:02:00Z', { rule: 'first_move', amountZat: '210063825000', sources: [C, B], incident: 'inc-B', fractionOfPeak: 0.2759, destination: 'known', txids: [TX(2), TX(3)] }),
];

test('an incident becomes one story: steps in time order, first move before drain at the same minute', () => {
  const s = stories(feed);
  assert.deepEqual(s.map((x: any) => x.key), ['d2', 'inc-A', 'inc-B']); // newest activity first; the warning is not a story
  const a = s.find((x: any) => x.key === 'inc-A');
  assert.deepEqual(a.steps.map((x: any) => x._canary.rule), ['first_move', 'drain']);
  assert.equal(a.top, 'drain');
  assert.equal(a.first.destination, 'shielded');
});

test('a story carries the largest amount (a running total counts), every source and every transaction once', () => {
  const b = stories(feed).find((x: any) => x.key === 'inc-B');
  assert.equal(b.amountZat, '412062355000');
  assert.deepEqual(b.sources, [C, B]);
  assert.deepEqual(b.txids, [TX(2), TX(3), TX(7)]);
  assert.equal(b.top, 'escalation');
});

test('an alert without an incident is its own story; a deshield is never merged with a drain', () => {
  const d = stories(feed).find((x: any) => x.key === 'd2');
  assert.equal(d.top, 'deshield');
  assert.equal(d.steps.length, 1);
});

test('a malformed amount or date in one row never throws and never wins "largest"', () => {
  const bad = [item('x', 'not a date', { rule: 'first_move', amountZat: '12.5', sources: [A] }), ...feed];
  const s = stories(bad);
  assert.equal(s.length, 4);
  assert.equal(s.find((x: any) => x.key === 'x').amountZat, null); // shown as "?", never as 0.00
  assert.equal(summary(s, []).largest.key, 'inc-A');
  assert.equal(stories([{ id: 'y' } as any, null as any]).length, 0); // no _canary: not a big move
});

test('the gauge prefers a whale drain\'s share of balance, else the 30-day peak, and rounds down to 0.1%', () => {
  const a = stories(feed).find((x: any) => x.key === 'inc-A');
  assert.deepEqual(gaugeOf(a), { fraction: 0.8522, text: '85.2%', label: 'of its 30-day peak' });
  const w = stories([item('wd', '2027-01-02T00:00:00Z', { rule: 'whale_drain', amountZat: '100', sources: [A], shareBp: 8_999, fractionOfPeak: 0.5 })])[0];
  assert.deepEqual(gaugeOf(w), { fraction: 0.8999, text: '89.9%', label: 'of its balance' });
  assert.equal(gaugeOf(stories(feed).find((x: any) => x.key === 'd2')), null); // unknown peak (0 or missing): no gauge
  const big = stories([item('p', '2027-01-02T00:00:00Z', { rule: 'first_move', amountZat: '1', sources: [A], fractionOfPeak: 1.7 })])[0];
  assert.equal(gaugeOf(big).fraction, 1); // the bar never overflows; the engine can report more than the peak
  assert.equal(gaugeOf(big).text, '170.0%');
});

test('the summary counts stories, distinct wallets (deshields have none) and small signals; never sums amounts', () => {
  const s = stories(feed), w = feed.filter((i) => i._canary.rule === 'warning');
  const r = summary(s, w);
  assert.equal(r.moves, 3);
  assert.equal(r.wallets, 2);
  assert.equal(r.signals, 1);
  assert.equal(r.largest.amountZat, '1373226641920');
  assert.deepEqual(summary([], []), { moves: 0, wallets: 0, signals: 0, largest: null });
});

test('server rows use the same "in step" rule as the status: tip within 3 blocks and an answer in the last 2 minutes', () => {
  const now = Date.parse('2027-01-02T10:41:00Z'), ok = '2027-01-02T10:40:59Z', old = '2027-01-02T10:38:00Z';
  const hb = { chainTip: 100, servers: { 'zec.rocks:443': { tip: 100, okAt: ok }, 'b:443': { tip: 96, okAt: ok }, 'c': { tip: 100, okAt: old }, 'd': null } };
  assert.deepEqual(serverRows(hb, now), [
    { name: 'zec.rocks', ok: true, tip: 100 }, { name: 'b', ok: false, tip: 96 }, { name: 'c', ok: false, tip: 100 }, { name: 'd', ok: false, tip: null }]);
  assert.deepEqual(serverRows(null, now), []);
});

const NOW = Date.parse('2027-01-02T10:45:00Z');
test('the timeline spans at least 24 hours and at most 7 days, ending now', () => {
  const t = timeline(stories(feed), [], NOW);
  assert.equal(t.t1, NOW);
  assert.ok(t.t0 <= NOW - 24 * 3600e3);
  const old = item('o', '2026-12-01T00:00:00Z', { rule: 'first_move', amountZat: '500000000000', sources: [A] });
  const t2 = timeline(stories([old, ...feed]), [], NOW);
  assert.ok(t2.t0 >= NOW - 7 * 86400e3 - 3600e3);
  assert.equal(t2.bubbles.some((b: any) => b.key === 'o'), false); // older than the window: not drawn, still listed
});

test('timeline bubbles: higher means bigger (log scale), the biggest gets the largest radius, a future time is drawn at now', () => {
  const future = item('f', '2027-01-02T11:00:00Z', { rule: 'deshield', amountZat: '100000000000' });
  const t = timeline(stories([future, ...feed]), [], NOW);
  const by = (k: string) => t.bubbles.find((b: any) => b.key === k);
  assert.ok(by('inc-A').cy < by('inc-B').cy && by('inc-B').cy < by('d2').cy);
  assert.ok(by('inc-A').r > by('d2').r);
  assert.equal(by('f').cx, t.x(NOW));
  for (const b of t.bubbles) assert.ok(b.cx >= t.left && b.cx <= t.right && Number.isFinite(b.cy), b.key);
});

test('timeline labels go on the largest bubbles only where they do not collide', () => {
  const near = [0, 1, 2, 3, 4].map((i) => item(`n${i}`, `2027-01-02T07:1${i}:00Z`, { rule: 'deshield', amountZat: `${1_000_000_000_000 + i}` }));
  const t = timeline(stories(near), [], NOW);
  const labelled = t.bubbles.filter((b: any) => b.label);
  assert.equal(labelled.length, 1); // five bubbles within 4 minutes: one label, the rest would overlap
  assert.equal(labelled[0].label, '10,000.00');
});

test('timeline ticks: one per small signal inside the window, hour gridlines labelled in UTC, dates at midnight', () => {
  const w = feed.filter((i) => i._canary.rule === 'warning');
  const t = timeline(stories(feed), [...w, item('w0', '2020-01-01T00:00:00Z', { rule: 'warning', amountZat: '1' })], NOW);
  assert.equal(t.signals.length, 1);
  assert.ok(t.grid.length >= 2);
  assert.ok(t.grid.some((g: any) => g.label === '2 Jan'));
  assert.ok(t.grid.every((g: any) => /^\d\d:00$|^\d{1,2} [A-Z][a-z]{2}$/.test(g.label)), JSON.stringify(t.grid));
  assert.deepEqual(timeline([], [], NOW).bubbles, []); // an empty feed still draws an axis
});

test('hhmm is UTC', () => {
  assert.equal(hhmm(Date.parse('2027-01-02T07:13:59Z')), '07:13');
  assert.equal(hhmm(Number.NaN), '');
});

test('a label that would sit on another bubble moves to that bubble instead', () => {
  const a = item('a', '2027-01-02T05:00:00Z', { rule: 'deshield', amountZat: '1000000000000' }); // 10,000 ZEC
  const b = item('b', '2027-01-02T06:20:00Z', { rule: 'deshield', amountZat: '900000000000' }); // 9,000 ZEC, where a's label would go
  const t = timeline(stories([a, b]), [], NOW);
  const by = (k: string) => t.bubbles.find((x: any) => x.key === k);
  assert.equal(by('a').label, undefined);
  assert.equal(by('b').label, '9,000.00');
});

test('a whale drain on the same transaction as a first move and drain is the same coins: one story, not two', () => {
  const tx = TX(9);
  const rows = [
    item('wd', '2027-01-02T07:13:00Z', { rule: 'whale_drain', amountZat: '1373226641920', sources: [A], shareBp: 9_999, txids: [tx] }),
    item('f1', '2027-01-02T07:13:00Z', { rule: 'first_move', amountZat: '1373226641920', sources: [A], incident: 'inc-W', txids: [tx] }),
    item('d1', '2027-01-02T07:13:00Z', { rule: 'drain', amountZat: '1373226641920', sources: [A], incident: 'inc-W', txids: [tx] }),
    item('other', '2027-01-02T08:00:00Z', { rule: 'deshield', amountZat: '100000000000', txids: [TX(10)] }),
  ];
  const s = stories(rows);
  assert.equal(s.length, 2);
  const w = s.find((x: any) => x.steps.length === 3);
  assert.deepEqual(w.steps.map((x: any) => x._canary.rule), ['first_move', 'drain', 'whale_drain']);
  assert.equal(w.top, 'whale_drain');
  assert.deepEqual(w.txids, [tx]);
  assert.equal(summary(s, []).moves, 2);
});
