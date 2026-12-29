// Cross-checks the indexer's 30-day history against the chain: for each address, the number of mined transactions in
// the same height window, read from a light-wallet server (GetTaddressTxids). Read-only. Usage:
//   node tools/baseline-check.ts <baselines.json> <address> [address ...]
import fs from 'node:fs';
import { call } from '../../src/lightwalletd.ts';
import { message, fieldBytes, fieldVarint } from '../../src/proto.ts';
import { DEFAULTS } from '../src/engine.ts';

const [file, ...addrs] = process.argv.slice(2);
const b = JSON.parse(fs.readFileSync(file, 'utf8'));
const SPAN = 30 * DEFAULTS.dailyBlocks;
let bad = 0;
for (const a of addrs) {
  const row = b.addresses[a]; const tip = row?.tip ?? b.tip;
  // In 5-day pieces: servers end a single long stream for a busy address (gRPC deadline).
  let count = 0, cut = false, err = '';
  const STEP = 5 * DEFAULTS.dailyBlocks;
  try {
    for (let from = tip - SPAN + 1; from <= tip; from += STEP) {
      const range = message(fieldBytes(1, fieldVarint(1, from)), fieldBytes(2, fieldVarint(1, Math.min(tip, from + STEP - 1))));
      const r = await call('zec.rocks:443', 'GetTaddressTxids', message(fieldBytes(1, new TextEncoder().encode(a)), fieldBytes(2, range)), { timeoutMs: 300_000, maxMs: 300_000 });
      count += r.msgs.length; cut ||= r.cut;
    }
  } catch (e) { err = ` (error: ${(e as Error).message.slice(0, 80)})`; }
  const same = !cut && !err && count === row.txsInWindow;
  if (!same) bad++;
  console.log(`${a} indexer=${row.txsInWindow} chain=${count}${cut ? ' (cut)' : ''}${err} ${same ? 'MATCH' : 'DIFFERENT'}`);
}
process.exit(bad ? 1 : 0);
