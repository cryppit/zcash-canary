import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrameReader } from '../src/frames.ts';

const frame = (body: number[]) => Buffer.from([0, 0, 0, 0, body.length, ...body]);

test('a message split across chunks comes out once, whole', () => {
  const r = new FrameReader();
  const f = frame([1, 2, 3, 4, 5]);
  assert.deepEqual(r.push(f.subarray(0, 3)), []);
  assert.deepEqual(r.push(f.subarray(3, 7)), []);
  assert.deepEqual(r.push(f.subarray(7)).map((m) => [...m]), [[1, 2, 3, 4, 5]]);
});

test('two messages in one chunk come out in order', () => {
  const r = new FrameReader();
  const out = r.push(Buffer.concat([frame([9]), frame([7, 8])]));
  assert.deepEqual(out.map((m) => [...m]), [[9], [7, 8]]);
});

test('a compressed frame is refused, not misread', () => {
  const r = new FrameReader();
  assert.throws(() => r.push(Buffer.from([1, 0, 0, 0, 1, 0])), /compressed/);
});
