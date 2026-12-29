import { test } from 'node:test';
import assert from 'node:assert/strict';
import { watchList } from '../src/watchlist.ts';

test('every watched address is its own unit and carries no owner name', () => {
  const labels = { addresses: [
    { address: 't1A', balanceZat: '5', claims: [{ kind: 'identity', label: 'Example Exchange Hot Wallet', entity: 'hot' }] },
    { address: 't1B', balanceZat: '7', claims: [{ kind: 'identity', label: 'Example Exchange Hot Wallet', entity: 'hot' }] },
    { address: 't1C', balanceZat: '9', claims: [] },
  ] };
  assert.deepEqual(watchList(labels), [{ address: 't1A', cluster: 't1A' }, { address: 't1B', cluster: 't1B' }, { address: 't1C', cluster: 't1C' }]);
});
