import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fromHex } from '../oracle/src/bytes.ts';
import { keyHealth, type SignatureRecord } from '../oracle/src/bonsai-health.ts';
import { signaturesFromTxs, type FoundSignature } from '../src/signatures.ts';
import { emptyState, addSignatures, summarize, flagged } from '../src/keystate.ts';

const KAT = JSON.parse(readFileSync(new URL('../oracle/vectors/bonsai_kat.json', import.meta.url), 'utf8')) as {
  cases: Array<{ name: string; valid: boolean; public_key: string; message: string; context: string; signature: string }>;
};
const rec = (c: (typeof KAT.cases)[number]): SignatureRecord => ({ publicKey: fromHex(c.public_key), message: fromHex(c.message), context: fromHex(c.context), signature: fromHex(c.signature) });
const found = (rs: SignatureRecord[], txid = 'aa'.repeat(32)): FoundSignature[] => rs.map((record, index) => ({ txid, index, record }));
const fixture = (name: string) => {
  const V = JSON.parse(readFileSync(new URL(`../oracle/vectors/${name}`, import.meta.url), 'utf8')) as { transactions: { txid: string; hex: string }[]; prevouts: { txid: string; hex: string }[] };
  return signaturesFromTxs(V.transactions, new Map(V.prevouts.concat(V.transactions).map((x) => [x.txid, x.hex]))).records;
};
const parity = (sigs: FoundSignature[]) => {
  const s = addSignatures(emptyState(), sigs).state;
  const ours = summarize(s);
  const theirs = keyHealth(sigs.map((x) => x.record)).map((k) => ({
    publicKey: k.publicKey, signatures: k.signatures, invalid: k.invalid, nonCanonical: k.nonCanonical,
    regularPositions: k.regularPositions, positionsSeen: k.positionsSeen, signedTwice: k.signedTwice,
  }));
  assert.deepEqual(ours, theirs);
};

test('same per-key verdicts as the oracle\'s keyHealth on every known-answer vector', () => parity(found(KAT.cases.map(rec))));
test('same per-key verdicts on the Mainnet NU8 fixture', () => parity(fixture('mainnet_nu8.json')));
test('same per-key verdicts on the Testnet PQ fixture', () => parity(fixture('testnet_pq.json')));

test('Bonsai\'s own rule-breaking pair is flagged; the clean vectors are not', () => {
  const pair = KAT.cases.filter((c) => c.name === '32-byte-message' || c.name === 'second-counter-in-layer-0');
  assert.equal(pair.length, 2);
  const s = addSignatures(emptyState(), found(pair.map(rec))).state;
  const f = flagged(s);
  assert.equal(f.length, 1);
  assert.ok(f[0].signedTwice.length > 0 || f[0].nonCanonical > 0);
  const clean = KAT.cases.filter((c) => c.valid && c.name !== 'second-counter-in-layer-0');
  assert.deepEqual(flagged(addSignatures(emptyState(), found(clean.map(rec))).state), []);
});

test('the state round-trips through JSON, and a rule break split across two runs is still caught', () => {
  const pair = KAT.cases.filter((c) => c.name === '32-byte-message' || c.name === 'second-counter-in-layer-0').map(rec);
  const first = addSignatures(emptyState(), found([pair[0]], '01'.repeat(32))).state;
  const reloaded = JSON.parse(JSON.stringify(first));
  assert.deepEqual(flagged(reloaded), []);
  const second = addSignatures(reloaded, found([pair[1]], '02'.repeat(32))).state;
  assert.equal(flagged(second).length, 1);
});

test('adding a signature that was already seen changes nothing (a rescan after a reorg is safe)', () => {
  const sigs = fixture('testnet_pq.json');
  const once = addSignatures(emptyState(), sigs);
  const twice = addSignatures(JSON.parse(JSON.stringify(once.state)), sigs);
  assert.equal(once.added, sigs.length);
  assert.equal(twice.added, 0);
  assert.deepEqual(summarize(twice.state), summarize(once.state));
});
