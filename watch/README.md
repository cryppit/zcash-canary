# Canary Watch

Large ZEC leaving the biggest transparent Zcash wallets, read from the chain as it happens. Keyless and read-only: the
watcher streams the mempool and reads every block through public light-wallet servers (lightwalletd), applies a fixed set
of rules, and writes a JSON Feed, an Atom feed, a heartbeat and a static watch page.

**Status:** being tested; not yet a public service. The feeds and page are not hosted anywhere yet.

## What it watches

The 300 largest transparent addresses by balance, from ZecBlock's rich list, checked against Blockchair's top 100
(`labels/watchlist.ts`; rebuilt weekly). Addresses and balances only: the feed never names an owner, and who holds an
address is for the reader to work out.

Each address counts on its own until it spends together with other addresses in one transaction; from then on they count
as one wallet (common-input ownership, read from the chain), so change sent back to any of them nets out. An address
that is not on the list joins the wallet the same way: its coins in that transaction count in the move, the watcher
pulls its other unspent coins with one light-wallet call right after the alert, and its later sends count against the
wallet. Joins are permanent and chain on (an address that joined can bring in the next one), for t-addresses and
post-quantum (Bonsai) inputs alike.

## The rules

| Alert | When |
|---|---|
| First move | 1,000 ZEC or more leaves a watched address. For an address that rarely sends: within a day, and at least a quarter of its 30-day peak, or to a new address, the shielded pool or an address it tested earlier. For an address that sends on most days: within an hour, and at least three times its usual busiest hour or 90% of what it held; or within a day, at least ten times its usual day. |
| Running total | After a first move, the running total crosses 10,000 or 100,000 ZEC, or 25, 50 or 90% of the 30-day peak. |
| Drain | After a first move, the address falls 90% of the way to zero within an hour (144 blocks), by at least 1,000 ZEC. |
| Burst | Far more sends of 5 ZEC or more than usual within 15 minutes: at least 5, ten times the address's normal rate, and 1,000 ZEC or more in total. |
| Deshield | 1,000 ZEC or more leaves the shielded pools in one transaction and lands on new transparent addresses. |
| Warning | Under 5 ZEC sent to a new address (not listed once a wallet has made 10 such sends in a day), or dust from an address that looks like one the wallet paid. Warnings never raise an alert by themselves. |

"New address" means no history before one day ago. "Usual" figures come from each address's last 30 days
(`tools/baselines.ts`): the median day's outflow and the median day's busiest hour, quiet days counting as zero. An
address that sends on most days is judged by the hour, because half of its days are above its usual day and it pays new
addresses all the time. Blocks are 25 seconds since NU7.

A block counts only when two servers report the same block at that height. A mempool sighting alerts at once and is
followed by "confirmed" or "dropped (never mined)". If a block both servers agreed on is later replaced, the replacement
is read too.

## What it cannot see

- Moves inside the shielded pools: invisible by design.
- Change sent back to a brand-new address looks like a payment on chain, so it counts as leaving.
- From an address that sends on most days, taking less than three times its usual busiest hour and leaving more than a
  tenth behind looks like a normal hour.
- Alerts describe transactions, not intent: a wallet rotation and a theft look the same.
- A transaction that was only in a replaced block keeps its "confirmed" status (it is almost always mined again soon).
- Joins assume that addresses spending together have one owner. A service that combines different customers' coins in one
  transaction would join them wrongly.
- A post-quantum (Bonsai) input that joins a wallet counts, but its other unspent coins are not pulled: the chain shows
  its output commitment, not an address the light-wallet servers can be asked about. Its later coins are seen as they
  arrive.
- At most 64 earlier transactions are read to find the senders of one transaction's other inputs, and at most 5,000
  coins are pulled per join; anything over that is counted in the watcher's health, and the wallet's balance reads low.
- A pull is only taken from a server that has reached the height the watcher has read. One that fails is retried for
  that address after 2, 4, 8 ... (at most 64) blocks and given up after 8 retries (counted); until then the watcher reads
  the senders of every transaction's inputs, so a joined address's sends are not missed meanwhile.

## Checked against real data

- **Backtest:** five 2026 moves replayed through the live code (`src/backtest.ts`); each alerted on its first moving
  transaction: a publicly reported hot-wallet theft (first move, running total, drain), a never-spent top holder emptying
  itself (first move, drain), a nine-year-dormant address moving its coins (first move, running total, first move,
  drain), a 47,501 ZEC deshield onto new transparent addresses (7 deshield alerts, including two 1,000 ZEC pieces) and a
  multisig (t3) address moving in fixed-size steps (first move, drain). The case data are third-party API snapshots
  that are not redistributed here. With other senders joining (30 Dec 2026), the same five alert on the same
  transactions; two amounts grew by exactly the co-spenders' coins: 7,750 to 13,249.99968 ZEC (one other address) and
  65,309.32 to 65,535.98 ZEC (five other t3 addresses), checked against the raw transactions.
- **First day live (28–29 Dec 2026, about 3,000 blocks):** six quiet holders moving whole balances (5,759 to 21,171 ZEC)
  to new addresses, each with its drain. Four alerts were routine busy-wallet traffic.
- **Busy wallets:** 30 days of the 12 watched addresses with a usual daily outflow (28 Dec baselines; the other 288 are
  quiet), replayed through the live code with every send going to a new address (the hardest case). Judging them against
  their usual day still let 153 routine first moves through (5.1 a day); judging them by the hour leaves 33 (1.1 a day;
  one wallet gives 11 of them). At 200 random moments per wallet, a send of everything the wallet held then alerted
  every time (2,400 of 2,400) under both rules. The balance histories are third-party API snapshots that are not
  redistributed here.
- **Baselines:** for 7 addresses (0 to 6,079 transactions in 30 days), the indexer's transaction count matches the chain
  (`tools/baseline-check.ts`, GetTaddressTxids); for one address, all 116 per-transaction balance changes match the
  chain, read from the raw transactions and the 189 earlier transactions they spend.

## Privacy

- The watch page (`site/`) fetches only `all.json` and `heartbeat.json` from its own site, under a strict Content
  Security Policy. No third-party scripts, fonts or images.
- To follow your own addresses, paste them into the filter: the list lives after the `#` in the page's address, which a
  browser never sends to a server, and the filtering happens on your device.
- A per-address feed (`address/<address>.atom`) exists, but subscribing to one tells the host which address you follow.
- Explorer links go to Blockchair, so opening one tells Blockchair what you looked at.

## Run it

Node 22.18 or later. From the repository root:

```bash
npm ci --ignore-scripts
cd watch
node labels/watchlist.ts            # the watch list (labels/labels.json)
node tools/baselines.ts             # 30-day baselines (labels/baselines.json); used only if under a day old
node tools/watch.ts 168             # watch for a week (then restart: it resumes from data/checkpoint.json)
```

Output goes to `data/`: `alerts.jsonl` (every alert), `site/` (feeds, heartbeat and page) and `health.json` (private:
heights, errors, memory). `node tools/watch.ts 168 host:443 host:443` picks the servers. `ops/` has example systemd units,
a journal size cap, and a weekly refresh (`refresh.sh`, `canary-refresh.timer`) that rebuilds the watch list and
baselines, keeps the old files if a rebuild looks wrong, then restarts the watcher.

Push channels (ntfy, Nostr, webhook) are built and tested but not switched on: pushes are written to
`data/push-dryrun.jsonl` only, capped at 6 an hour (running totals and drains always go through).

## Tests

`npm run test:watch` from the root (168 tests: engine rules and published negative cases, joined senders, watcher,
reorgs, checkpoints, feeds, page helpers, baselines). The engine is pure and deterministic: the same transactions always give the same alerts
and receipts.
