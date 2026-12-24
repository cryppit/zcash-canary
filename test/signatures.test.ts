import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { signaturesFromFixture } from '../oracle/tools/bonsai-health.ts';
import { signaturesFromTxs, signatureId } from '../src/signatures.ts';
import { toHex } from '../oracle/src/bytes.ts';

const fixture = (name: string) => new URL(`../oracle/vectors/${name}`, import.meta.url);
const load = (name: string) => JSON.parse(readFileSync(fixture(name), 'utf8')) as { transactions: { txid: string; hex: string }[]; prevouts: { txid: string; hex: string }[] };
const flat = (r: { publicKey: Uint8Array; message: Uint8Array; context: Uint8Array; signature: Uint8Array }) =>
  [r.publicKey, r.message, r.context, r.signature].map(toHex).join(':');

for (const name of ['mainnet_nu8.json', 'testnet_pq.json']) {
  test(`same Bonsai signatures as the oracle's fixture tool on ${name}`, () => {
    const V = load(name);
    const ours = signaturesFromTxs(V.transactions, new Map(V.prevouts.concat(V.transactions).map((x) => [x.txid, x.hex])));
    const oracle = signaturesFromFixture(fixture(name));
    assert.ok(oracle.length > 0);
    assert.deepEqual(ours.records.map((s) => flat(s.record)), oracle.map(flat));
    assert.deepEqual(ours.unchecked, []);
  });
}

test('a transaction whose spent coins are missing is reported unchecked, not skipped silently', () => {
  const V = load('mainnet_nu8.json');
  const pq = V.transactions.filter((x) => x.hex.startsWith('07000080'));
  const out = signaturesFromTxs(pq, new Map());
  assert.equal(out.records.length, 0);
  assert.ok(out.unchecked.length > 0);
  assert.ok(out.unchecked.every((u) => /^[0-9a-f]{64}$/.test(u.txid) && u.missing.length > 0));
});

test('each signature has a stable id: txid, its position among the transaction\'s Bonsai checks, and the key', () => {
  const V = load('testnet_pq.json');
  const out = signaturesFromTxs(V.transactions, new Map(V.prevouts.concat(V.transactions).map((x) => [x.txid, x.hex])));
  const ids = out.records.map((s) => signatureId(s));
  assert.equal(new Set(ids).size, ids.length, 'ids are unique (one input can check two keys: the key is part of the id)');
  assert.ok(ids.every((id) => /^[0-9a-f]{64}:\d+:[0-9a-f]{80}$/.test(id)), ids[0]);
});
