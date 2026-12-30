import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressUtxosRequest, parseAddressUtxos } from '../src/lightchain.ts';
import { decode, all, num, str, fieldBytes, fieldVarint, message } from '../../src/proto.ts';

const enc = (s: string) => new TextEncoder().encode(s);
// One reply as zec.rocks (lightwalletd) and eu.fastz.cash (Ztreamer) sent it on 30 Dec 2026: the txid is in protocol
// (reversed) byte order; checked against GetTransaction, whose output at that index pays the address the same value.
const reply = (txidDisplay: string, index: number, value: bigint, height: number, address: string) => message(
  fieldBytes(1, Uint8Array.from(Buffer.from(txidDisplay, 'hex').reverse())), fieldVarint(2, index), fieldBytes(3, Uint8Array.from([0x76, 0xa9])),
  fieldVarint(4, value), fieldVarint(5, height), fieldBytes(6, enc(address)));

test('GetAddressUtxos replies become coins with the txid in display order', () => {
  const t = '959d9f744a21f679' + '00'.repeat(24);
  const list = message(fieldBytes(1, reply(t, 1, 35_747_829_410_000n, 3_687_281, 't1A')), fieldBytes(1, reply('ab'.repeat(32), 0, 1_000_000n, 3_690_212, 't1B')));
  assert.deepEqual(parseAddressUtxos(list), [
    { txid: t, index: 1, address: 't1A', value: 35_747_829_410_000n, height: 3_687_281 },
    { txid: 'ab'.repeat(32), index: 0, address: 't1B', value: 1_000_000n, height: 3_690_212 },
  ]);
  assert.deepEqual(parseAddressUtxos(new Uint8Array()), []);
});

test('the request names every address once, from height 1, with a cap on the reply', () => {
  const m = decode(addressUtxosRequest(['t1A', 't1B'], 5_000));
  assert.deepEqual(all(m, 1).map((b) => new TextDecoder().decode(b)), ['t1A', 't1B']);
  assert.equal(num(m, 2), 1n);
  assert.equal(num(m, 3), 5_000n);
  assert.equal(str(m, 1), 't1A');
});
