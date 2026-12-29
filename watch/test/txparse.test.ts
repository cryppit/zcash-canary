import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseRaw, scriptToAddress, addressToScript } from '../src/txparse.ts';

const fx = JSON.parse(fs.readFileSync(new URL('./data/fixtures.json', import.meta.url), 'utf8'));
const v4 = JSON.parse(fs.readFileSync(new URL('../../test/data/zecrocks-v4-1000000.json', import.meta.url), 'utf8'));

test('P2PKH and P2SH scripts round-trip to Mainnet t1 / t3 addresses (ZIP 320 example key hash)', () => {
  const script = '76a9148286bf790866805397e3a947640b77a43f0b43a588ac';
  assert.equal(scriptToAddress(script), 't1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yC');
  assert.equal(addressToScript('t1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yC'), script);
  assert.equal(scriptToAddress(addressToScript('t3NwcYPizti8NBtofRa2NhLtK7Mdw4vKhCW')), 't3NwcYPizti8NBtofRa2NhLtK7Mdw4vKhCW');
  assert.equal(scriptToAddress('6a0401020304'), null); // OP_RETURN: no address
  assert.throws(() => addressToScript('t1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yD'), /checksum/);
});

for (const t of fx.txs) {
  test(`${t.kinds.join(', ')} ${t.txid.slice(0, 12)}: inputs, outputs and pool flows match ZecBlock's independent reading`, () => {
    const p = parseRaw(t.hex);
    const z = t.zecblock;
    assert.equal(p.txid, t.txid);
    assert.equal(p.version, z.version);
    assert.deepEqual(p.inputs.map((i) => [i.prevTxid, i.prevIndex]), z.inputs.map((i: any) => [i.prev_txid, i.prev_vout]));
    const ours = p.outputs.filter((o) => !o.pq).map((o) => [o.index, o.address, o.value.toString()]);
    const theirs = z.outputs.filter((o: any) => /^t[13]/.test(o.address)).map((o: any) => [o.vout_index, o.address, o.value]);
    assert.deepEqual(ours, theirs);
    const vb = ['valueBalanceSaplingZat', 'valueBalanceOrchardZat', 'valueBalanceIronwoodZat'].map((f) => BigInt(z[f]));
    assert.equal(p.shieldedOut, vb.filter((v) => v > 0n).reduce((a, b) => a + b, 0n));
    assert.equal(p.shieldedIn, -vb.filter((v) => v < 0n).reduce((a, b) => a + b, 0n));
  });
}

test('v7 PQ outputs are kept, keyed by commitment, with their value', () => {
  const t = fx.txs.find((x: any) => x.kinds.includes('pq-or-unaddressed-output'));
  const p = parseRaw(t.hex);
  const pq = p.outputs.filter((o) => o.pq);
  assert.ok(pq.length >= 1);
  assert.match(pq[0].address!, /^pq:[0-9a-f]+$/);
  assert.equal(pq.reduce((s, o) => s + o.value, 0n).toString(), t.zecblock.outputs.filter((o: any) => !/^t[13]/.test(o.address)).reduce((s: bigint, o: any) => s + BigInt(o.value), 0n).toString());
});

test('v4 transactions parse: prevouts and outputs', () => {
  for (const [txid, raw] of Object.entries(v4.txs) as Array<[string, any]>) {
    const hex = typeof raw === 'string' ? raw : raw.hex;
    const p = parseRaw(hex);
    assert.equal(p.txid, txid);
    assert.equal(p.version, 4);
    assert.ok(p.outputs.length >= 1);
  }
});
