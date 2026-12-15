# Confirmed-Demand Momentum — Pump.fun 6H Paper Trading

[![make.fun · u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/cendelobening/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/cendelobening/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic paper-trading bot for the make.fun pump.fun replay harness
(`agent-fun/replay/v2`), written from scratch in a single `main.ts` with no
dependencies (Node 22 standard library only; the wire protocol is implemented
directly, no vendored SDK).

## Strategy

Most pump.fun coins die within minutes, and on the dev window chasing strong
recent buy flow systematically bought local tops. The bot therefore buys
**early and cheap**, never a fresh create blindly and never vertical heat:

- **Entry filter** — coin younger than ~6 minutes, real SOL reserve between
  2 and 6 SOL (somebody real has bought, the move is not over), price
  1.05x–2x its create price, price not already dumped 15% from its peak, and
  no requirement of strong recent flow. Candidates rank cheapest-first, one
  entry per mint, and fresh entries are paced at least 900 slots apart so the
  book holds a diversified handful of ideas instead of chasing every print.
- **Sizing** — 0.06 SOL target, always capped at 0.9% of the curve's real
  reserve (inside the harness 1% order cap), minimum 0.015 SOL.
- **Pyramiding** — one add at a time into positions already up 20%+ and still
  actively trading, total cost per mint capped at 0.18 SOL.
- **Exits** — hard stop at -8% (dumps gap fast), trailing stop once a position
  has been up 12% (sell on a 15% giveback from the peak), take profit at
  +80%, a ~2-minute time stop, a stale stop when trading dies, and an
  immediate exit if the real reserve collapses. Fees are ~1.25% per side, so
  the bot never churns and exits are always full-position.

Deterministic by construction: no clock, no randomness, no network; candidate
ties break by mint id, so both verification runs produce identical orders.

## Run

The harness speaks newline-delimited JSON on stdin/stdout (a `hello`, then
`batch` messages; the bot answers each batch with one `reply` echoing its
`seq`, sending `orders` for that slot):

```sh
node main.ts   # Node 22.18+ runs the TypeScript directly
```

Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```
