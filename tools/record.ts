// Records real lightwalletd replies as test data (hex of each gRPC message), read-only:
//   node tools/record.ts <host> <start> <end> <txid> > test/data/<name>.json
import { call, blockRangeRequest, txFilterRequest } from '../src/lightwalletd.ts';
import { toHex } from '../oracle/src/bytes.ts';
const [host, start, end, txid] = process.argv.slice(2);
const blocks = (await call(host, 'GetBlockRange', blockRangeRequest(Number(start), Number(end)), { timeoutMs: 120_000 })).msgs.map(toHex);
const tx = (await call(host, 'GetTransaction', txFilterRequest(txid))).msgs.map(toHex);
console.log(JSON.stringify({ source: `${host}, GetBlockRange ${start}-${end} (PQ_TRANSPARENT) and GetTransaction ${txid}, recorded ${new Date().toISOString()}`, blocks, tx }, null, 1));
