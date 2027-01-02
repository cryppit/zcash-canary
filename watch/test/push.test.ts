import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PushPolicy } from '../src/push.ts';
import type { Alert } from '../src/engine.ts';

let n = 0;
const al = (rule: Alert['rule'], cluster: string, height: number, o: Partial<Alert> = {}): Alert =>
  ({ id: `a${++n}`, rule, cluster, height, status: 'confirmed', sources: [], txids: [`t${n}`], amountZat: 1n, receipt: 'r', ...o });

test('warnings and status updates go to the feed only, never to push', () => {
  const p = new PushPolicy();
  assert.deepEqual(p.offer(al('warning', 'x', 1)), []);
  assert.deepEqual(p.offer(al('status', 'x', 1)), []);
});

test('pushes per topic are capped in a window; the overflow is counted and announced with the next push', () => {
  const p = new PushPolicy({ maxPerWindow: 2, windowBlocks: 144 });
  const out = [1, 2, 3, 4].map((i) => p.offer(al('first_move', `c${i}`, 100 + i)));
  assert.deepEqual(out.map((o) => o.length), [1, 1, 0, 0]);
  assert.equal(p.suppressed('all'), 2);
  const later = p.offer(al('first_move', 'c5', 100 + 145));
  assert.equal(later.length, 1);
  assert.equal(later[0].moreSince, 2);
  assert.equal(p.suppressed('all'), 0);
});

test('a higher band for an incident always breaks through the cap', () => {
  const p = new PushPolicy({ maxPerWindow: 1, windowBlocks: 144 });
  assert.equal(p.offer(al('first_move', 'ex', 100, { incident: 'I', band: '1000 ZEC' })).length, 1);
  assert.equal(p.offer(al('first_move', 'other', 101)).length, 0);
  const esc = p.offer(al('escalation', 'ex', 102, { incident: 'I', band: '10000 ZEC' }));
  assert.equal(esc.length, 1);
  assert.equal(esc[0].breakthrough, true);
});

test('each push carries its topics: everything, the cluster, and each source address', () => {
  const p = new PushPolicy();
  const [x] = p.offer(al('drain', 'hot', 100, { sources: ['t1A', 't1B'] }));
  assert.deepEqual(x.topics, ['all', 'cluster:hot', 'address:t1A', 'address:t1B']);
});

test('the push cap survives a restart: a saved policy still holds the seventh push in the hour', () => {
  const p = new PushPolicy();
  for (let i = 0; i < 6; i++) assert.equal(p.offer(al('first_move', `c${i}`, 100 + i)).length, 1);
  const restarted = new PushPolicy({}, JSON.parse(JSON.stringify(p.state())));
  assert.deepEqual(restarted.offer(al('first_move', 'c7', 110)), []);
  assert.equal(restarted.suppressed('all'), 1);
  const next = restarted.offer(al('first_move', 'c8', 100 + 144)); // the window has moved on
  assert.equal(next.length, 1);
  assert.equal(next[0].moreSince, 1); // and says what was held back
});

test('a whale drain is pushed like a first move: capped, not a breakthrough', () => {
  const p = new PushPolicy({ maxPerWindow: 1, windowBlocks: 144 });
  assert.equal(p.offer(al('whale_drain', 'w', 100))[0]?.breakthrough, false);
  assert.equal(p.offer(al('whale_drain', 'w2', 101)).length, 0);
});

test('whale drains have their own cap: the current rules push exactly as they would without them', () => {
  const run = (withWhale: boolean) => {
    const p = new PushPolicy(); const out: unknown[] = [];
    for (let i = 0; i < 5; i++) out.push(p.offer(al('first_move', `f${i}`, 100 + i, { id: `fm${i}` })).map((x) => [x.alert.id, x.moreSince, x.topics]));
    if (withWhale) assert.equal(p.offer(al('whale_drain', 'w', 105)).length, 1);
    for (let i = 5; i < 8; i++) out.push(p.offer(al('first_move', `f${i}`, 101 + i, { id: `fm${i}` })).map((x) => [x.alert.id, x.moreSince, x.topics]));
    return { out, state: { recent: p.state().recent, held: p.state().held } };
  };
  assert.deepEqual(run(true), run(false));
  const p = new PushPolicy({ maxPerWindow: 1, windowBlocks: 144 });
  p.offer(al('whale_drain', 'w', 100)); p.offer(al('whale_drain', 'w2', 101));
  const restored = new PushPolicy({ maxPerWindow: 1, windowBlocks: 144 }, p.state());
  assert.equal(restored.offer(al('whale_drain', 'w3', 102)).length, 0); // the whale cap survives a restart
  assert.equal(restored.offer(al('first_move', 'f', 102)).length, 1);   // and never takes the current rules' room
});
