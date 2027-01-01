// The watcher's data/ folder is git-ignored, so a fresh checkout has none. tools/watch.ts must create it before it
// reads or writes anything there: on 1 Jan 2027 the first deploy lost its first two alerts to ENOENT on alerts.jsonl.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../tools/watch.ts', import.meta.url), 'utf8');

test('tools/watch.ts creates data/ before its first read or write there', () => {
  const mk = src.indexOf('fs.mkdirSync(dataDir, { recursive: true })');
  assert.ok(mk > 0, 'no mkdirSync(dataDir, { recursive: true })');
  const uses = ['readFileSync(checkpointFile', 'appendFileSync(', 'writeFileSync(', "readFileSync(new URL('alerts.jsonl', dataDir)"]
    .map((s) => src.indexOf(s)).filter((i) => i >= 0);
  assert.ok(uses.length >= 3);
  for (const i of uses) assert.ok(mk < i, `data/ is used at offset ${i} before it is created at ${mk}`);
});
