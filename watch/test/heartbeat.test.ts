import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heartbeat } from '../src/heartbeat.ts';
import { staleness } from '../site/watch-core.js';

const health = { confirmedHeight: 110, safeHeight: 109, disagreements: 2,
  counts: { mempoolTxs: 5, blockTxs: 3, watchedSpends: 1, deposits: 0, freshLookups: 1 },
  hosts: { a: { height: 110, errors: 1, offHash: 0 }, b: { height: 110, errors: 0, offHash: 2 }, c: { height: 109, errors: 0, offHash: 0 } } };
const NOW = Date.parse('2026-12-28T12:00:00Z');

test('the heartbeat carries time, heights and per-server state only: no addresses, no counts of watched activity', () => {
  const ok = { a: '2026-12-28T11:59:58.000Z', b: '2026-12-28T11:59:59.000Z' };
  const hb = heartbeat(health, { a: 111, b: 111, c: 110 }, '2026-12-28T12:00:00.000Z', ok);
  assert.deepEqual(hb, { version: 1, at: '2026-12-28T12:00:00.000Z', safeHeight: 109, chainTip: 111, disagreements: 2,
    servers: { a: { tip: 111, errors: 1, offHash: 0, okAt: ok.a }, b: { tip: 111, errors: 0, offHash: 2, okAt: ok.b }, c: { tip: 110, errors: 0, offHash: 0, okAt: null } } });
});

const recent = new Date(NOW - 20_000).toISOString();
const hb = (o: Record<string, unknown> = {}) => ({ ...heartbeat(health, { a: 111, b: 111, c: 110 }, new Date(NOW - 30_000).toISOString(), { a: recent, b: recent, c: recent }), ...o });

test('a recent heartbeat, close to the tip, with servers in step, is not stale', () => {
  assert.deepEqual(staleness(hb(), NOW), { stale: false, down: false, reasons: [] });
});

test('no heartbeat, or an unreadable one, is stale', () => {
  assert.deepEqual(staleness(null, NOW), { stale: true, down: true, reasons: ['No heartbeat from the watcher: it may be down.'] });
  assert.equal(staleness({ version: 1 }, NOW).stale, true);
});

test('a heartbeat older than five minutes is stale and says how old', () => {
  const r = staleness(hb({ at: new Date(NOW - 7 * 60_000).toISOString() }), NOW);
  assert.deepEqual(r, { stale: true, down: false, reasons: ['The watcher last reported 7 minutes ago.'] });
});

test('more than 12 blocks behind the chain is stale and says by how much', () => {
  const r = staleness(hb({ safeHeight: 91 }), NOW);
  assert.deepEqual(r, { stale: true, down: false, reasons: ['The watcher is 20 blocks behind the chain.'] });
});

test('fewer than two servers in step means blocks cannot be confirmed', () => {
  const r = staleness(hb({ servers: { a: { tip: 111, errors: 0, offHash: 0, okAt: recent }, b: { tip: 90, errors: 9, offHash: 0, okAt: recent }, c: { tip: 0, errors: 9, offHash: 0, okAt: null } } }), NOW);
  assert.deepEqual(r, { stale: true, down: false, reasons: ['Only 1 of 3 servers is in step with the chain: new blocks cannot be confirmed.'] });
});

test('servers that stopped answering are not in step, even at the last tip they gave (all unreachable is not "fresh")', () => {
  const old = new Date(NOW - 3 * 60_000).toISOString();
  const r = staleness(hb({ safeHeight: 111, servers: { a: { tip: 111, errors: 40, offHash: 0, okAt: old }, b: { tip: 111, errors: 40, offHash: 0, okAt: old }, c: { tip: 111, errors: 40, offHash: 0, okAt: old } } }), NOW);
  assert.deepEqual(r, { stale: true, down: false, reasons: ['Only 0 of 3 servers are in step with the chain: new blocks cannot be confirmed.'] });
});

test('the heartbeat may say how many addresses are watched (a count only), and leaves the key out otherwise', () => {
  const at = '2026-12-28T12:00:00.000Z';
  assert.equal(heartbeat(health, { a: 111 }, at, {}, 300).watching, 300);
  assert.ok(!('watching' in heartbeat(health, { a: 111 }, at)));
  assert.ok(!('watching' in heartbeat(health, { a: 111 }, at, {}, Number.NaN)));
});
