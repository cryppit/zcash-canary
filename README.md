# Zcash Canary

Smoke alarms for Zcash signer mistakes that no node checks. Keyless and read-only: every new block and the mempool are
read through public lightwalletd servers, and the result is published as a page and a JSON file.

**Live:** https://cryppit.github.io/zcash-canary/ · **Status file:** https://cryppit.github.io/zcash-canary/data/status.json

**Also here:** [Canary Watch](watch/) (`watch/`), an always-on watcher for large ZEC leaving the biggest transparent
wallets. Being tested; not yet a public service.

## The first canary: Bonsai's counter rule (ZIP 274)

ZIP 274 tells a Bonsai signer to use the smallest qualifying counter at every layer, and a one-time key must never sign
two different values. Verifiers check neither, so a signature that breaks a rule is still valid and every node accepts
it. Two signer builds that pick different counters make one one-time key sign two different values, which cheapens
forgery for that key, much like a reused ECDSA nonce.

The job is scheduled every 15 minutes, but GitHub's free scheduler runs it much less often, usually every few hours.
Each run, the canary:

1. asks a lightwalletd server for every block since its last run (and the 20 before, in case of a reorg), filtered to
   transactions with post-quantum inputs (`GetBlockRange` with `PQ_TRANSPARENT`);
2. fetches each of those transactions and the transactions whose coins they spend (`GetTransaction`);
3. checks every Bonsai signature with [zcash-digest-oracle](https://github.com/cryppit/zcash-digest-oracle)'s own code,
   pinned by commit as the `oracle/` submodule: the smallest counter at every layer, and per key and position, whether
   two different one-time signatures exist;
4. reads the mempool (`GetMempoolStream`) and checks its Bonsai signatures against everything seen so far, so a bad
   signature that is still waiting there when a run happens shows before it is mined. Most transactions are mined
   between runs; the block scan catches those.

It starts at NU8 activation (block 3,685,000), when Bonsai coins became spendable on Mainnet.

## Checked against independent data

On 24 December 2026 a run capped at block 3,703,900 found 286 Bonsai signatures from 75 keys in 166 transactions over
18,901 blocks, all clean: the same numbers as the oracle's NU8 replay, which read the same blocks from a different
source (an explorer API). The tests check, on recorded server replies, that blocks 3,685,000-3,685,028 hold exactly the
oracle fixture's first 8 Bonsai spends, and that the canary's per-key verdicts equal the oracle's `keyHealth` on
Bonsai's known-answer vectors (including Bonsai's own pair that breaks the rule) and on both chain fixtures.

## What is public and what isn't

`status.json` says how many keys broke a rule, never which ones, and holds no txid, key or hash (every message is
scrubbed of long hex before it is written, and so are the run logs). The state the canary keeps between runs (per key
and position, a SHA-256 of each one-time signature, plus recent mempool transactions with post-quantum inputs, so a
mempool-only finding can be reproduced) would identify a flagged key, so it is kept out of the published site, in the
GitHub Actions cache. That cache is not a secret store: this repository's workflows, including pull-request workflows,
can read it. It is all derived from public chain data, so anyone running the code gets the same answer; keeping it off
the page only avoids pointing at a key before its wallet knows. If the cache is lost, the next run rebuilds it from NU8
activation. If a key is ever flagged, see [SECURITY.md](SECURITY.md).

## When it fails

Nothing is skipped quietly. If a server leaves a block out, returns a transaction whose txid doesn't match, or the
oracle and a mined transaction disagree, the block is not counted and the run reports an error; the next run tries
again, on another server if needed. The page turns amber, and once it has been failing for over two hours (with runs
hours apart, that is the second failed run) the scheduled job fails too, so the maintainers get GitHub's failure email.
A run that would take over 15 minutes (a rebuild) saves its progress and continues in the next run. GitHub turns
scheduled workflows off after 60 days without activity in a public repository, so the page turns amber ("stale") 12
hours after the last run.

## Run it yourself

```sh
git clone --recurse-submodules https://github.com/cryppit/zcash-canary
cd zcash-canary && npm ci
node src/main.ts --saved my-state.json --out out    # first run: every block since NU8, a few minutes
node src/main.ts --saved my-state.json --out out    # later runs: new blocks only
npm test                                            # offline, on recorded data
```

Node 22.18 or later. `--servers host:port,...` picks other lightwalletd servers; a server is used only if it reports
Mainnet, NU8's branch ID (`0x42E13092`) and `pqCompactSupport`. The defaults are zec.rocks (ECC lightwalletd) and
Cipherscan (Ztreamer). Exit code 2 means a key is flagged; 3 means the canary has been failing for over two hours.

## More canaries

The page is meant to hold more than one. A canary is a check that needs only public chain data, fails closed, and
names nothing it shouldn't. Ideas are welcome on the [forum thread](https://forum.zcashcommunity.com/t/60424); thanks
to zeckzodel for the canary dashboard idea.

MIT licensed. No tracking, no keys, no writes to the chain.
