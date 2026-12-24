import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { signaturesFromFixture } from '../oracle/tools/bonsai-health.ts';
import { signaturesFromTxs, signatureId } from '../src/signatures.ts';
import { toHex, fromHex } from '../oracle/src/bytes.ts';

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

test('each signature has a stable id: txid, its position among the transaction\'s Bonsai checks, the key and a hash of the signature', () => {
  const V = load('testnet_pq.json');
  const out = signaturesFromTxs(V.transactions, new Map(V.prevouts.concat(V.transactions).map((x) => [x.txid, x.hex])));
  const ids = out.records.map((s) => signatureId(s));
  assert.equal(new Set(ids).size, ids.length, 'ids are unique (one input can check two keys: the key is part of the id)');
  assert.ok(ids.every((id) => /^[0-9a-f]{64}:\d+:[0-9a-f]{80}:[0-9a-f]{32}$/.test(id)), ids[0]);
});

import { txidOf, transparentOutputs } from '../src/signatures.ts';
import { parseTx } from '../oracle/src/tx.ts';

const V4 = JSON.parse(readFileSync(new URL('./data/zecrocks-v4-1000000.json', import.meta.url), 'utf8')) as { txs: Record<string, string> };

test('txidOf matches the chain for v4 (recorded), v5/v6 and v7 (fixtures) transactions', () => {
  for (const [id, hex] of Object.entries(V4.txs)) { assert.ok(hex.startsWith('04000080')); assert.equal(txidOf(hex), id); }
  for (const name of ['mainnet_nu8.json', 'testnet_pq.json']) {
    const V = load(name);
    for (const x of V.transactions.concat(V.prevouts)) assert.equal(txidOf(x.hex), x.txid, `${name} ${x.txid}`);
  }
});

test('transparentOutputs reads v4 outputs, and equals the oracle\'s parser on v5/v6', () => {
  for (const hex of Object.values(V4.txs)) {
    const outs = transparentOutputs(hex).legacy;
    assert.ok(outs.length > 0);
    for (const o of outs) { assert.equal(o.value.length, 8); assert.ok([23, 25].includes(o.script.length), `script ${o.script.length}`); }
  }
  for (const name of ['mainnet_nu8.json', 'testnet_pq.json']) {
    for (const x of load(name).prevouts.filter((p) => !p.hex.startsWith('07000080'))) {
      const ours = transparentOutputs(x.hex).legacy;
      const theirs = parseTx(fromHex(x.hex)).vout;
      assert.deepEqual(ours.map((o) => toHex(o.value)), theirs.map((o) => toHex(o.value)));
      assert.deepEqual(ours.map((o) => toHex(o.script)), theirs.map((o) => toHex(o.scriptPubKey.subarray(1))));
    }
  }
});

test('a PQ transaction whose spent coin does not check out is a problem, not a silent skip', () => {
  const V = load('mainnet_nu8.json');
  const raw = new Map(V.prevouts.concat(V.transactions).map((x) => [x.txid, x.hex]));
  const pq = V.transactions.filter((t) => t.hex.startsWith('07000080') && signaturesFromTxs([t], raw).records.length > 0)[0];
  const src = spentTxidsFor(pq.hex)[0];
  const other = V.transactions.find((t) => t.txid !== src && t.hex.startsWith('07000080') && t.txid !== pq.txid)!;
  const tampered = new Map(raw); tampered.set(src, other.hex);
  const out = signaturesFromTxs([pq], tampered);
  assert.equal(out.problems.length, 1, JSON.stringify(out.problems));
  assert.equal(out.problems[0].txid, pq.txid);
  const clean = signaturesFromTxs(V.transactions, raw);
  assert.deepEqual(clean.problems, []);
});

import { spentTxids as spentTxidsFor } from '../src/signatures.ts';
