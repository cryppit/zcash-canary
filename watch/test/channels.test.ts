import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ntfyRequests } from '../src/channels/ntfy.ts';
import { nostrEvent, verifyNostr } from '../src/channels/nostr.ts';
import { checkTarget, signBody } from '../src/channels/webhook.ts';
import type { PushItem } from '../src/push.ts';

const item: PushItem = { topics: ['all', 'cluster:hot', 'address:t1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yC'], moreSince: 3, breakthrough: false,
  alert: { id: 'tx1:first_move:hot', rule: 'first_move', cluster: 'hot', height: 100, status: 'mempool', sources: ['t1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yC'],
    txids: ['tx1'], amountZat: 1_719_772_463_872n, receipt: 'r', destination: 'fresh' } };

test('ntfy: only to the fixed host, one request per topic, safe topic names, and the overflow note', () => {
  const r = ntfyRequests(item, 'First move: 17,197.72 ZEC left address t1VmmGiy…by9yC to a new address', { base: 'https://ntfy.cryppit.example', token: 'tk' });
  assert.deepEqual(r.map((x) => x.url), ['https://ntfy.cryppit.example/zcw-all', 'https://ntfy.cryppit.example/zcw-cluster-hot',
    'https://ntfy.cryppit.example/zcw-t1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yC']);
  assert.equal(r[0].headers.Authorization, 'Bearer tk');
  assert.match(r[0].body, /3 more since the last push: see the feed/);
  assert.throws(() => ntfyRequests(item, 't', { base: 'http://ntfy.cryppit.example' }), /https/);
  assert.throws(() => ntfyRequests(item, 't', { base: 'https://ntfy.cryppit.example/x?y' }), /bare origin/);
});

test('nostr: a NIP-01 event whose id and signature verify, and any tampering fails', () => {
  const sk = new Uint8Array(32).fill(1); // test-only key
  const ev = nostrEvent('First move: 17,197.72 ZEC', [['t', 'zcash']], 1_800_000_000, sk);
  assert.match(ev.id, /^[0-9a-f]{64}$/);
  assert.equal(verifyNostr(ev), true);
  assert.equal(verifyNostr({ ...ev, content: ev.content + '!' }), false);
});

test('webhook (self-host only): https, allowlisted host, and no private, loopback, link-local or mapped addresses', () => {
  const allow = ['hooks.example.org'];
  assert.equal(checkTarget('https://hooks.example.org/a', ['93.184.216.34'], allow), null);
  assert.match(checkTarget('http://hooks.example.org/a', ['93.184.216.34'], allow)!, /https/);
  assert.match(checkTarget('https://evil.example/a', ['93.184.216.34'], allow)!, /allowlist/);
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '64:ff9b::a00:1'])
    assert.match(checkTarget('https://hooks.example.org/a', ['93.184.216.34', ip], allow)!, /private|reserved/, ip);
});

test('webhook signature: HMAC-SHA256 over timestamp and body, so a replayed or edited body fails', () => {
  const a = signBody('{"x":1}', 'secret', 1_800_000_000);
  assert.match(a, /^t=1800000000,v1=[0-9a-f]{64}$/);
  assert.notEqual(signBody('{"x":2}', 'secret', 1_800_000_000), a);
  assert.notEqual(signBody('{"x":1}', 'secret', 1_800_000_001), a);
});
