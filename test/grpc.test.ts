import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { call, frame, closeAll, getTransaction } from '../src/lightwalletd.ts';

let server: http2.Http2Server; let host = '';
before(async () => {
  server = http2.createServer();
  server.on('stream', (stream, headers) => {
    const m = String(headers[':path']).split('/').pop();
    const ok = { ':status': 200, 'content-type': 'application/grpc' };
    if (m === 'Ok') { stream.respond(ok, { waitForTrailers: true }); stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' })); stream.end(Buffer.from(frame(Uint8Array.of(1, 2, 3)))); }
    else if (m === 'Fail') { stream.respond(ok, { waitForTrailers: true }); stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '5', 'grpc-message': 'not found' })); stream.end(); }
    else if (m === 'TrailersOnly') { stream.respond({ ...ok, 'grpc-status': '13', 'grpc-message': 'boom' }, { endStream: true }); }
    else if (m === 'NoStatus') { stream.respond(ok); stream.end(Buffer.from(frame(Uint8Array.of(9)))); }
    else if (m === 'Hold') { stream.respond(ok); stream.write(Buffer.from(frame(Uint8Array.of(7, 7)))); }
    else if (m === 'GetTransaction') { stream.respond(ok, { waitForTrailers: true }); stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' })); stream.end(); }
    // 'Silent': never answers
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { closeAll(); server.close(); });

test('a normal call returns its messages', async () => {
  assert.deepEqual((await call(host, 'Ok')).msgs, [Uint8Array.of(1, 2, 3)]);
});
test('a non-zero grpc-status in the trailers rejects', async () => {
  await assert.rejects(call(host, 'Fail'), /status 5 \(not found\)/);
});
test('a trailers-only error response rejects', async () => {
  await assert.rejects(call(host, 'TrailersOnly'), /status 13/);
});
test('a stream that ends without any grpc-status rejects', async () => {
  await assert.rejects(call(host, 'NoStatus'), /status missing/);
});
test('a stream held open (the mempool stream) returns what arrived by maxMs', async () => {
  const r = await call(host, 'Hold', new Uint8Array(), { maxMs: 300 });
  assert.equal(r.cut, true);
  assert.deepEqual(r.msgs, [Uint8Array.of(7, 7)]);
});
test('a server that never answers is an error, not an empty mempool', async () => {
  await assert.rejects(call(host, 'Silent', new Uint8Array(), { maxMs: 300 }), /no response/);
});
test('an empty GetTransaction answer is an error that does not name the txid', async () => {
  const txid = 'ab'.repeat(32);
  await assert.rejects(getTransaction(host, txid), (e: Error) => !e.message.includes(txid) && /empty/.test(e.message));
});
