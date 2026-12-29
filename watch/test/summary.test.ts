import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize, type Event } from '../src/summary.ts';

const ev: Event[] = [
  { t: 'mempool', host: 'a', txid: 'x', at: 1_000 },
  { t: 'mempool', host: 'b', txid: 'x', at: 1_400 },
  { t: 'mempool', host: 'a', txid: 'x', at: 5_000 }, // replayed after a reconnect: first-seen stays 1000
  { t: 'mempool', host: 'a', txid: 'y', at: 2_000 },
  { t: 'block', host: 'a', height: 10, seenAt: 11_000, time: 10, txids: ['cb', 'x', 'y', 'z'] },
  { t: 'block', host: 'b', height: 10, seenAt: 12_000, time: 10, txids: ['cb', 'x', 'y', 'z'] },
];

test('coverage counts block transactions (coinbase excluded) seen in that host\'s mempool first', () => {
  const s = summarize(ev);
  assert.equal(s.hosts.a.blockTxs, 3); // x, y, z (cb is the first transaction: coinbase)
  assert.equal(s.hosts.a.seenFirst, 2);
  assert.equal(s.hosts.b.seenFirst, 1);
});

test('lead is block-seen minus first mempool sighting, per host, in seconds', () => {
  const s = summarize(ev);
  assert.deepEqual(s.hosts.a.leadSeconds, [9, 10]); // x: 11000-1000, y: 11000-2000, sorted
  assert.deepEqual(s.hosts.b.leadSeconds, [10.6]);
});

test('cross-host delay compares first sightings of the same txid', () => {
  const s = summarize(ev);
  assert.deepEqual(s.crossHostSeconds, { 'a->b': [0.4] });
  assert.deepEqual(s.blockSeenDeltaSeconds, { 'a->b': [1] });
});

test('blocks seen during the warm-up window are left out: their transactions predate the recording', () => {
  const s = summarize([{ t: 'start', at: 0 } as Event, ...ev], 11_500);
  assert.equal(s.hosts.a.blocks, 0); // seen at 11000, inside the 11.5 s warm-up
  assert.equal(s.hosts.b.blocks, 1); // seen at 12000
});
