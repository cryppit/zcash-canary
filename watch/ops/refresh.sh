#!/bin/bash
# Weekly: rebuild the watch list (the 300 largest transparent addresses) and each address's 30-day baseline, then
# restart the watcher so it starts fresh on them. Read-only network calls (ZecBlock, Blockchair, light-wallet servers).
# A rebuild that looks wrong (fewer than 250 addresses, or baselines for fewer than 90% of them) keeps the old files.
set -euo pipefail
cd "$(dirname "$0")/.."
stamp=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p labels/previous
cp labels/labels.json "labels/previous/labels-$stamp.json"
[ -f labels/baselines.json ] && cp labels/baselines.json "labels/previous/baselines-$stamp.json"
node labels/watchlist.ts --top=300
n=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("labels/labels.json","utf8")).addresses.length)')
if [ "$n" -lt 250 ]; then
  echo "refresh: only $n addresses, keeping the previous watch list"; cp "labels/previous/labels-$stamp.json" labels/labels.json; exit 1
fi
node tools/baselines.ts
ok=$(node -e 'const b=JSON.parse(require("fs").readFileSync("labels/baselines.json","utf8"));const v=Object.values(b.addresses);console.log(Math.floor(100*v.filter(x=>x.complete).length/v.length))')
if [ "$ok" -lt 90 ]; then
  echo "refresh: baselines complete for only $ok%, keeping the previous files"
  cp "labels/previous/labels-$stamp.json" labels/labels.json
  [ -f "labels/previous/baselines-$stamp.json" ] && cp "labels/previous/baselines-$stamp.json" labels/baselines.json
  exit 1
fi
ls -1t labels/previous/labels-*.json | tail -n +9 | xargs -r rm --   # keep 8 weeks
ls -1t labels/previous/baselines-*.json 2>/dev/null | tail -n +9 | xargs -r rm --
echo "refresh: $n addresses, baselines $ok% complete"
