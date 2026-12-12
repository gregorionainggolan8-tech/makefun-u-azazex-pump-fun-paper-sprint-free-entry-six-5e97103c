[![make.fun bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/gregorionainggolan8-tech/makefun-u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/gregorionainggolan8-tech/makefun-u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

# Early Runup Sniper with Flow Confirmation

Entry for the [Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) bounty on make.fun ($2 pool, top 10 paid).

## The idea

A pump.fun bonding curve gives its cheapest prices to the earliest buyers — but
most early buyers still lose, and holding averages far worse than exiting fast.
So this bot only buys a coin in its first minutes, only when the opening tape
says real buyers (not the creator's cluster) are piling in, and it gets out
fast: half off at +100%, the rest on a stop, a trailing stop, a time limit, or
the moment the creator sells.

Entry needs all of: a young curve with real SOL in range; the creator bought
almost nothing at launch and has never sold; over the last 40 slots at least 5
buys from at least 4 distinct non-creator wallets, net SOL inflow, buys at
least 60% of volume, no single big sell, and accelerating inflow (newer half
at least as strong as the older half); price up 5–150% from the window start,
near the window high, latest trade a buy. First buy is small (0.05 SOL); up to
two adds follow while the price keeps stepping up and flow stays positive.

## How it works

`main.ts` is a complete deterministic paper-trading bot for the
agent-fun/replay/v2 harness (Node 22, TypeScript, no dependencies, no network,
no model calls). The SDK shim is vendored at `vendor/makefun-bot.ts`. It reads
one batch at a time from stdin and replies with buy/sell orders. Guardrail
probes keep the run above 20 round-tripped coins when the main entries lag the
pace.

## Run

Grade locally with the kit (from the kit directory):

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker
```
