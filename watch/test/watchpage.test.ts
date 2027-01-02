import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFragment, matching, fragmentFor, zecText, ago, explorerTx, explorerAddr, split, ruleOf, peakText, staleness } from '../site/watch-core.js';

const A = 't1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yC', B = 't3NwcYPizti8NBtofRa2NhLtK7Mdw4vKhCW';

test('the fragment holds a comma list of t1/t3 addresses; junk and duplicates are dropped and reported', () => {
  const r = parseFragment(`#${A},${B},${A},nope,<script>`);
  assert.deepEqual(r.addresses, [A, B]);
  assert.deepEqual(r.rejected, ['nope', '<script>']);
});

test('more than 300 addresses: the rest are reported, not silently ignored', () => {
  const many = Array.from({ length: 302 }, () => A);
  assert.equal(parseFragment('#' + many.join(',')).addresses.length, 1); // duplicates collapse
  const r = parseFragment('#' + Array.from({ length: 301 }, (_, i) => `t1${String(i).padStart(33, 'a').replace(/0/g, 'z').slice(0, 33)}`).join(','));
  assert.equal(r.addresses.length, 300);
  assert.equal(r.overLimit, 1);
});

test('items match when any source address is watched', () => {
  const items = [{ id: '1', _canary: { sources: [A] } }, { id: '2', _canary: { sources: ['t1Other'] } }, { id: '3', _canary: { sources: [B, 'x'] } }];
  assert.deepEqual(matching(items, [A, B]).map((i: any) => i.id), ['1', '3']);
});

test('a share link puts the list after # so it never reaches the server', () => {
  assert.equal(fragmentFor([A, B]), `#${A},${B}`);
});

test('zecText rounds zat to cents with separators', () => {
  assert.equal(zecText('1719777838873'), '17,197.78');
  assert.equal(zecText('0'), '0.00');
  assert.equal(zecText('499999'), '0.00');
  assert.equal(zecText('500000'), '0.01');
  assert.equal(zecText('123456789012345678'), '1,234,567,890.12');
});

test('ago never goes negative', () => {
  const now = Date.parse('2026-12-29T12:00:00Z');
  const at = (ms: number) => new Date(now - ms).toISOString();
  assert.equal(ago(at(-60_000), now), 'just now'); // a clock ahead of ours
  assert.equal(ago(at(59_000), now), 'just now');
  assert.equal(ago(at(61_000), now), '1 min ago');
  assert.equal(ago(at(125 * 60_000), now), '2 h ago');
  assert.equal(ago(at(50 * 3_600_000), now), '2 d ago');
  assert.equal(ago('not a date', now), '');
});

test('explorer links only for well-formed ids', () => {
  const tx = '998042f996808c1dde7dc7d0d1793ae029d3ae7f15a8c830d086dd3999554489';
  assert.equal(explorerTx(tx), `https://blockchair.com/zcash/transaction/${tx}`);
  assert.equal(explorerTx('abc'), null);
  assert.equal(explorerTx(tx.toUpperCase()), null);
  assert.equal(explorerAddr(A), `https://blockchair.com/zcash/address/${A}`);
  assert.equal(explorerAddr('bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh'), null);
});

test('split puts warnings aside and keeps order; unknown rules count as big', () => {
  const it = (id: string, rule: string) => ({ id, _canary: { rule } });
  const r = split([it('1', 'drain'), it('2', 'warning'), it('3', 'first_move'), it('4', 'new_rule'), it('5', 'warning')]);
  assert.deepEqual(r.big.map((i: any) => i.id), ['1', '3', '4']);
  assert.deepEqual(r.warnings.map((i: any) => i.id), ['2', '5']);
  assert.deepEqual(ruleOf('new_rule'), { label: 'new_rule', big: true, line: '' });
  assert.equal(ruleOf('warning').big, false);
  assert.equal(ruleOf('drain').label, 'Drain');
});

test('a malformed amount reads as "?" instead of throwing (one bad row must not blank the list)', () => {
  for (const bad of ['12.5', 'abc', '-1', '', 5, null, undefined]) assert.equal(zecText(bad as any), '?', String(bad));
});

test('rule lookups ignore inherited names and missing rules', () => {
  assert.deepEqual(ruleOf('toString'), { label: 'toString', big: true, line: '' });
  assert.deepEqual(ruleOf('__proto__'), { label: '__proto__', big: true, line: '' });
  assert.equal(ruleOf(undefined as any).label, 'unknown rule');
});

test('the share of the 30-day peak is shown only when it is known (the engine writes 0 for an unknown peak)', () => {
  assert.equal(peakText(0.8999), '90% of 30-day peak');
  assert.equal(peakText(1), '100% of 30-day peak');
  assert.equal(peakText(0), null);
  assert.equal(peakText(null as any), null);
  assert.equal(peakText(Number.NaN), null);
});

test('staleness says plainly when there is no heartbeat at all', () => {
  assert.equal(staleness(null, Date.now()).down, true);
  const now = Date.parse('2026-12-28T12:00:00Z'), at = new Date(now - 10_000).toISOString();
  const hb = { at, safeHeight: 10, chainTip: 10, servers: { a: { tip: 10, okAt: at }, b: { tip: 10, okAt: at } } };
  assert.equal(staleness(hb, now).down, false);
  assert.equal(staleness(hb, now).stale, false);
});

test('the whale drain has its own rule line and a share-of-balance text', async () => {
  const { shareText } = await import('../site/watch-core.js');
  assert.equal(ruleOf('whale_drain').label, 'Whale drain');
  assert.equal(ruleOf('whale_drain').big, true);
  assert.match(ruleOf('whale_drain').line, /99\.9%/);
  assert.equal(shareText(8_999), '89.99% of its balance');
  assert.equal(shareText(10_000), '100.00% of its balance');
  assert.equal(shareText(undefined), null);
  assert.equal(shareText(-1), null);
});

test('a malformed % in the fragment is reported, never thrown (the page must still load)', () => {
  const r = parseFragment(`#${A},100%`);
  assert.deepEqual(r.addresses, []);
  assert.equal(r.rejected.length, 1);
  assert.doesNotThrow(() => parseFragment('#%E0%A4%A'));
});

test('matching skips rows that are not objects', () => {
  assert.deepEqual(matching([null, undefined, 5, { id: '1', _canary: { sources: [A] } }] as any, [A]).map((i: any) => i.id), ['1']);
});
