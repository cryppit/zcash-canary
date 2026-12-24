import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usable } from '../src/source.ts';
const base = { version: 'v0.7.0', vendor: 'ECC LightWalletD', chainName: 'main', blockHeight: 3_710_000, branchId: '42e13092', pqCompactSupport: true };
test('a server is used only on Mainnet, at NU8\'s branch ID, with PQ compact support', () => {
  assert.equal(usable(base), null);
  assert.match(usable({ ...base, chainName: 'test' })!, /chain test/);
  assert.match(usable({ ...base, branchId: '77190ad9' })!, /branch ID/);
  assert.match(usable({ ...base, pqCompactSupport: false })!, /PQ/);
});
