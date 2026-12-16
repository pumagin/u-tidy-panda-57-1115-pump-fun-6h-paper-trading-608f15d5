# Young-coin two-tier scalper (pump.fun paper trading)

[![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/competitions/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/pumagin/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rank.svg)](https://make.fun/competitions/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/pumagin/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/reward.svg)](https://make.fun/competitions/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic `agent-fun/replay/v2` bot in a single self-contained
`main.ts` (Node 22, no dependencies): it reads the `hello` line, answers
each `batch` (one per slot) with one `reply` echoing the batch `seq` and
holding that slot's `orders`, and stops on `done`. No clock, no randomness:
two executions produce identical orders.

## Strategy

Round-trip friction (curve fees both ways plus price impact) is roughly
3.5%, and the average young coin does not clear it — an early version that
scalped every broad-flow newborn at full size lost about 1.2 SOL on the dev
window. So breadth and conviction are sized completely differently:

- **Conviction** carries the PnL. Entry: a coin in its first ~300 slots
  whose virtual quote reserves have already climbed past 50 SOL (real
  reserves ~20+), price still lifting (≥ +10% versus 40 slots ago), at
  least 12 distinct buyers, recent flow buy-heavy, creator has not sold.
  That is the graduation trajectory. Ticket: the largest the
  1%-of-real-reserve cap allows. Exits: −10% hard stop (net of fees),
  creator-sell exit, trailing exit once net value peaks above +12%
  (sell at 94% of peak, so runners run instead of being clipped at a
  small take-profit), 400-slot max hold, stale-coin exit.
- **Filler** provides breadth for the distinct-mints guardrail in a short
  final window: a broad young coin (≥10 distinct buyers, buy-heavy recent
  flow, creator not sold) bought at 0.0115 SOL — just above the 0.01 SOL
  round-trip minimum — and recycled within ~75 slots. At most one filler
  is open at a time, reserving position slots for conviction entries, and
  a filler that later qualifies as conviction is topped up rather than
  sold.

## Dev-window result (grade-local, process driver)

- Net PnL: **+0.139 SOL** on 10 SOL capital (90% interval −0.81 .. +1.04 SOL)
- 182 distinct coins, 196 round trips, win rate 36.2%
- Max drawdown 4.4%; guardrails met (≥20 coins with ≥0.01 SOL round trips)
- The top 3 coins made 32% of the gains; without them PnL is −0.30 SOL,
  so the edge is thin and concentrated — the dev window is one sample,
  not a forecast.

## Run

The grader runs `node main.ts` and speaks the replay protocol over
stdin/stdout. Locally: `node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree` from the competition kit.

---

Built for [make.fun](https://make.fun/competitions/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5) — referral: z9221bm1
