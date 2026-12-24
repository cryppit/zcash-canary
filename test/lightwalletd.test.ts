import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fromHex } from '../oracle/src/bytes.ts';
import { parseCompactBlock, parseRawTransaction, blockRangeRequest, txFilterRequest, frame, unframe, protocolTxid, displayTxid } from '../src/lightwalletd.ts';
import { decode, varint } from '../src/proto.ts';
import { hasPqInputs } from '../src/signatures.ts';

const rec = JSON.parse(readFileSync(new URL('./data/zecrocks-3685000-3685028.json', import.meta.url), 'utf8')) as { blocks: string[]; tx: string[] };
const nu8 = JSON.parse(readFileSync(new URL('../oracle/vectors/mainnet_nu8.json', import.meta.url), 'utf8')) as { transactions: { txid: string; hex: string }[] };

test('the PQ transactions in a recorded GetBlockRange (blocks 3,685,000-3,685,028) are exactly the fixture\'s first 8 Bonsai spends', () => {
  const blocks = rec.blocks.map((h) => parseCompactBlock(fromHex(h)));
  assert.deepEqual(blocks.map((b) => b.height), Array.from({ length: 29 }, (_, i) => 3_685_000 + i));
  const pq = blocks.flatMap((b) => b.txs.filter((t) => t.pqVin.length > 0).map((t) => t.txid));
  const fixturePq = nu8.transactions.filter((t) => hasPqInputs(t.hex)).map((t) => t.txid);
  assert.equal(fixturePq.length, 8);
  assert.deepEqual(new Set(pq), new Set(fixturePq));
});

test('a recorded GetTransaction returns the fixture\'s bytes for the same txid (TxFilter byte order is right)', () => {
  const { hex, height } = parseRawTransaction(fromHex(rec.tx[0]));
  assert.equal(hex, nu8.transactions.find((t) => t.hex.startsWith('07000080'))!.hex);
  assert.ok(height >= 3_685_000n && height <= 3_685_028n, String(height));
});

test('requests encode as lightwalletd expects', () => {
  const m = decode(blockRangeRequest(3_685_000, 3_685_028));
  assert.equal(decode(m.get(1)![0] as Uint8Array).get(1)![0], 3_685_000n);
  assert.equal(decode(m.get(2)![0] as Uint8Array).get(1)![0], 3_685_028n);
  assert.deepEqual(m.get(3), [5n], 'PQ_TRANSPARENT only');
  const txid = 'b409d43ec145f1be5a454ed4f69b96f992902f8eeb7cd582b80f5a31ee3859bf';
  assert.equal(displayTxid(decode(txFilterRequest(txid)).get(3)![0] as Uint8Array), txid);
  assert.equal(displayTxid(protocolTxid(txid)), txid);
});

test('gRPC framing round-trips and refuses truncated or compressed frames', () => {
  const a = Uint8Array.of(1, 2, 3), b = new Uint8Array(300).fill(7);
  const both = new Uint8Array([...frame(a), ...frame(b)]);
  assert.deepEqual(unframe(both), [a, b]);
  assert.throws(() => unframe(both.subarray(0, both.length - 1)), /truncated/);
  const c = frame(a); c[0] = 1;
  assert.throws(() => unframe(c), /compressed/);
});

test('varints match protobuf\'s encoding at the byte boundaries', () => {
  assert.deepEqual(varint(0), Uint8Array.of(0));
  assert.deepEqual(varint(127), Uint8Array.of(0x7f));
  assert.deepEqual(varint(128), Uint8Array.of(0x80, 0x01));
  assert.deepEqual(varint(3_685_000), Uint8Array.of(0x88, 0xf5, 0xe0, 0x01));
  assert.throws(() => decode(Uint8Array.of(0x08, 0x80)), /truncated/);
});
