import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderFeeds, CAVEAT, type Stored } from '../src/feed.ts';

const fm: Stored = { id: 'tx1:first_move:hot', rule: 'first_move', cluster: 't1SrcAddressxxxxxxxx1234', height: 100,
  status: 'mempool', sources: ['t1SrcAddressxxxxxxxx1234'], txids: ['tx1'], amountZat: '1719772463872', fractionOfPeak: 0.9, destination: 'fresh', band: '90%',
  incident: 'tx1:first_move:hot', receipt: 'abc', observedAt: '2026-09-24T19:03:50.000Z' };
const st: Stored = { id: 'tx1:first_move:hot:confirmed', rule: 'status', cluster: 'hot', height: 101, status: 'confirmed', sources: [], txids: ['tx1'],
  amountZat: '0', refersTo: fm.id, receipt: 'def', observedAt: '2026-09-24T19:04:15.000Z' };
const warn: Stored = { id: 'w1', rule: 'warning', reason: 'probe', cluster: 'x', height: 99, status: 'confirmed', sources: ['t1Other'], txids: ['tw'],
  amountZat: '50000000', receipt: 'g', observedAt: '2026-09-24T18:30:00.000Z' };

test('a status update changes its alert entry instead of adding one', () => {
  const f = renderFeeds([warn, fm, st]);
  const all = JSON.parse(f['all.json']);
  assert.equal(all.items.length, 2);
  const item = all.items.find((i: any) => i.id === fm.id);
  assert.equal(item._canary.status, 'confirmed');
  assert.equal(item.date_modified, st.observedAt);
});

test('titles state facts only, with the amount in ZEC, and every entry carries the visibility caveat', () => {
  const item = JSON.parse(renderFeeds([fm])['all.json']).items[0];
  assert.equal(item.title, 'First move: 17,197.72 ZEC left address t1SrcAdd…1234 to a new address');
  assert.ok(item.content_text.includes(CAVEAT));
  assert.ok(item.content_text.includes('t1SrcAddressxxxxxxxx1234'));
  assert.ok(item.content_text.includes('tx1'));
  assert.ok(!/theft|hack|stolen/i.test(item.title + item.content_text));
});

test('newest first; one Atom and one JSON feed per source address; XML is escaped', () => {
  const f = renderFeeds([warn, { ...fm, cluster: 'A & B <test>' }]);
  assert.deepEqual(JSON.parse(f['all.json']).items.map((i: any) => i.id), [fm.id, 'w1']);
  assert.ok(f['address/t1SrcAddressxxxxxxxx1234.json'] && f['address/t1SrcAddressxxxxxxxx1234.atom'] && f['address/t1Other.json']);
  assert.ok(f['all.atom'].includes('A &amp; B &lt;test&gt;'));
  assert.ok(!f['all.atom'].includes('<test>'));
});

test('the same alerts always render the same bytes', () => {
  assert.equal(JSON.stringify(renderFeeds([fm, st, warn])), JSON.stringify(renderFeeds([fm, st, warn])));
});

test('an alert found while catching up after a restart says so, in the text and the JSON', () => {
  const item = JSON.parse(renderFeeds([{ ...fm, caughtUp: true }])['all.json']).items[0];
  assert.ok(item.content_text.includes('Found late: the watcher was restarted and caught up on blocks it had missed.'));
  assert.equal(item._canary.caughtUp, true);
  const normal = JSON.parse(renderFeeds([fm])['all.json']).items[0];
  assert.ok(!normal.content_text.includes('Found late'));
  assert.equal(normal._canary.caughtUp, false);
});

test('addresses only: no owner name reaches the feed, and the caveat makes no label claim', () => {
  const named = { ...fm, clusterName: 'Example Exchange Hot Wallet (a public label)' } as Stored;
  const f = renderFeeds([named]);
  assert.ok(!f['all.json'].includes('Example Exchange') && !f['all.atom'].includes('Example Exchange'));
  assert.ok(!/label/i.test(CAVEAT));
});

test('the JSON carries the share of the 30-day peak when the alert has one, and null when it does not', () => {
  const items = JSON.parse(renderFeeds([warn, fm])['all.json']).items;
  assert.equal(items.find((i: any) => i.id === fm.id)._canary.fractionOfPeak, 0.9);
  assert.equal(items.find((i: any) => i.id === warn.id)._canary.fractionOfPeak, null);
});

test('an escalation carries its running total in the JSON; other alerts carry null', () => {
  const esc: Stored = { ...fm, id: 'tx2:escalation:x', rule: 'escalation', amountZat: '100000000000', cumulativeZat: '1819772463872', band: '10,000 ZEC', observedAt: '2026-09-24T19:10:00.000Z' };
  const items = JSON.parse(renderFeeds([warn, esc])['all.json']).items;
  assert.equal(items.find((i: any) => i.id === esc.id)._canary.cumulativeZat, '1819772463872');
  assert.equal(items.find((i: any) => i.id === warn.id)._canary.cumulativeZat, null);
});

const wd: Stored = { id: 'tx9:whale_drain:t1SrcAddressxxxxxxxx1234', rule: 'whale_drain', cluster: 't1SrcAddressxxxxxxxx1234', height: 120, status: 'confirmed',
  sources: ['t1SrcAddressxxxxxxxx1234'], txids: ['tx9'], amountZat: '1719772463872', destination: 'fresh', shape: 'theft', whaleReason: 'whitehat_split',
  shareBp: 8_999, history: 'checked', receipt: 'w', observedAt: '2026-09-24T19:10:00.000Z' };

test('a whale drain has its own line: the share of the balance, the band, the history read; facts only', () => {
  const item = JSON.parse(renderFeeds([wd])['all.json']).items[0];
  assert.equal(item.title, 'Whale drain: address t1SrcAdd…1234 moved 89.99% of its balance, 17,197.72 ZEC, to a new address');
  assert.ok(item.content_text.includes('Share of the balance before: 89.99% (in the 89.90 to 90.00% band, both included)'));
  assert.ok(item.content_text.includes('History: read in full; it had sent before, its last send more than 0.01 ZEC, and never paid this address'));
  assert.ok(!/theft|hack|stolen/i.test(item.title + item.content_text));
  assert.deepEqual([item._canary.rule, item._canary.shape, item._canary.whaleReason, item._canary.shareBp, item._canary.history], ['whale_drain', 'theft', 'whitehat_split', 8_999, 'checked']);
  const bunker = JSON.parse(renderFeeds([{ ...wd, shape: 'bunker', whaleReason: 'max_transfer', shareBp: 10_000, destination: 'shielded' }])['all.json']).items[0];
  assert.equal(bunker.title, 'Whale drain: address t1SrcAdd…1234 moved 100.00% of its balance, 17,197.72 ZEC, to the shielded pool');
  assert.ok(bunker.content_text.includes('(99.90% or more)'));
  assert.ok(bunker.content_text.includes('History: read in full; its first send ever'));
  const un = JSON.parse(renderFeeds([{ ...wd, shape: undefined, history: 'unchecked' }])['all.json']).items[0];
  assert.ok(un.content_text.includes('History: not read within the watcher\'s limits, so whether it paid this address before is not checked'));
  assert.equal(un._canary.shape, null);
  const coins = JSON.parse(renderFeeds([{ ...wd, shape: undefined, history: 'unchecked', balanceFrom: 'coins' }])['all.json']).items[0];
  assert.ok(coins.content_text.includes('Share of the balance before (the watcher\'s own count of its coins, the history not read): 89.99%'));
  assert.equal(coins._canary.balanceFrom, 'coins');
  const edge = JSON.parse(renderFeeds([{ ...wd, shareBp: 9_000 }])['all.json']).items[0];
  assert.ok(edge.content_text.includes('90.00% (in the 89.90 to 90.00% band, both included)'));
});

test('the other rules\' feed entries are unchanged by the whale fields (no new keys)', () => {
  const item = JSON.parse(renderFeeds([fm])['all.json']).items[0];
  assert.deepEqual(Object.keys(item._canary), ['rule', 'status', 'cluster', 'sources', 'txids', 'amountZat', 'height', 'destination', 'fractionOfPeak',
    'cumulativeZat', 'band', 'incident', 'caughtUp', 'receipt']);
});
