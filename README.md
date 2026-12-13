# Pump.fun Paper Sprint — Selective Momentum Bot

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Fajargh/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-001/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Fajargh/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-001/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the make.fun pump.fun replay (10 SOL, 6h final window,
ranked on net PnL after fees). The replay charges ~125bps of curve fees per side
plus a fixed priority fee, and caps any single buy at 1% of a curve's real SOL
reserve — so churn is the main way to lose, and size can only be built by adding
over several batches as a reserve grows. This bot trades rarely and small first:

- **Momentum continuation** — a mature curve (≥200 slots old, 4–30 SOL real
  reserve) whose last 25 slots show broad net buy flow: ≥2.5 SOL net inflow,
  ≥8 buys from ≥8 distinct buyers, price up 5–100% and still near its window
  high, sell share ≤40%, no single buyer dominating.
- **Strict launch snipe** — only in the first 6 slots, only when the creator put
  0.5–1.5 SOL in and at least 6 other wallets already followed with almost no
  selling. Tiny target size.
- **Pyramid into strength only** — first chunk 0.06 SOL; adds of 0.12 SOL only
  while the position is up ≥5%, price stepped up from the last add, and net flow
  is still positive, up to ~1.2 SOL per momentum position. At most 4 main
  positions and 4.5 SOL total exposure; a drawdown brake shrinks new targets as
  equity falls from its peak.
- **Exits** — 15% stop loss, 22% trailing stop once up 12%, +120% take profit,
  creator-dump and flow-reversal exits, and time stops.
- **Guardrail probes** — the run needs ≥0.01 SOL round trips on ≥20 distinct
  coins. If real entries lag the 6h pace, the bot opens a 0.02 SOL probe on a
  liquid, non-dumping curve and sells it a few slots later — cheap insurance
  against missing the bar.

Deterministic: no clock reads, no randomness; time comes from event block times
and slot numbers, candidate ties break on the mint string.

On the kit's dev window with a local port of the replay engine: **+0.93 SOL net
over the first 6h** (42 round trips, 31 coins, max drawdown 6.4%) and
**+0.22 SOL over the full 24h** (148 trips, 113 coins, drawdown 13.9%). The dev
window is one sample, not a forecast; most of the PnL comes from a few winners,
which is the nature of bonding-curve momentum.

## Run it

Requires Node 22.18+ (the grader uses Node 22.23.4). No dependencies to install;
`vendor/makefun-bot.ts` is the kit SDK vendored byte for byte.

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout: it reads the
hello/batch/done messages the harness sends and replies with orders per batch.
Strategy parameters live in `DEFAULT_PARAMS` in `strategy.ts`.

<sub>Entered on [make.fun](https://make.fun/?ref=8cvj6bwy&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
