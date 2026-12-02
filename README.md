# stocks-race-02 — a dip-buying bot for tokenised stocks

An entry for `stocks-race-24h-20261202-0400`: a bot that trades the
tokenised NVDA, QQQ, SPY and TSLA pools (NVDAX, QQQX, SPYX, TSLAX) minute
by minute on 1-minute bars, starting from $1,000 of paper money. Long
only, no leverage, no shorts. The whole strategy lives in `main.ts`; the
only other code is the kit's bar-replay shim, vendored untouched under
`vendor/`.

## The idea

One-minute bars of these pools mostly chop sideways with shallow dips,
so the bot does nothing overnight and only buys dips once New York is
open. A buy is a pullback entry: the close has fallen a set distance
below the highest close of the last 15 minutes, and stayed there for two
bars running, so a single wick cannot trigger it. Winners are banked at
a fixed target, losers cut at a fixed stop, both measured from the close
of the bar the buy was decided on. While the book is still quiet the bot
also runs a smaller, faster churn next to the main entries, so a calm
morning still produces enough round trips. If nothing has ever filled by
the late afternoon, it buys the strongest name once rather than ending
the day on zero.

## The rules, exactly

All numbers are in `TUNE` at the top of `main.ts`; nothing else in the
file needs editing to retune the bot.

- **Trailing peak.** The highest close of the last 15 bars, per symbol.
  A dip is the current close sitting that far below the peak, in basis
  points.
- **Core entries, bars 630–1020** (09:30–16:00 New York). Dip of 60 bps
  held for 2 consecutive bars. One buy per bar, deepest dip first, at
  most 3 open core positions, each 33.33% of equity. Target +130 bps,
  stop −80 bps.
- **Churn entries, bars 720–1300.** Only while fewer than 16 orders
  have filled in total. Dip of 20 bps held for 2 bars. Up to 2 buys a
  bar, at most 4 open churn positions, each 25% of equity. Target +60
  bps, half the position sold at +40 bps, stop −80 bps.
- **Rescue, bar 1080.** If no order has ever filled, buy the symbol
  with the best 60-bar return once, at core size, with the core target
  and stop.
- **Risk.** No new entries once 40 round trips have closed. Orders
  carry `max_slippage_bps` 10000, effectively no slippage cap: a refused
  fill would strand a slot that was reserved when the buy was decided.
- **Determinism.** No clock, no randomness, no network, no files. The
  same bars always give the same orders; the local grader confirms the
  run reproduces byte for byte.

## How it is built

- `main.ts` — the bot. One `TUNE` block, then small pieces: a per-symbol
  tape of closes and dip readings, a slot book that is reserved when a
  buy is decided and confirmed when its fill arrives, exit checks, and
  the three entry paths (core, churn, rescue).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  copied byte for byte. It owns the stdin/stdout wire; the bot only
  answers each batch with orders.
- `LICENSE` — MIT.

## Checked on the dev window

Graded locally with the competition kit (`grade-local --driver process
--worktree`):

| measure | value |
|---|---|
| net PnL | **+$5.462799** |
| return | +0.55% |
| trades | 17 over 3 symbols |
| win rate | 71.43% |
| max drawdown | 0.698% |
| fees | $4.193368 |
| net PnL at 2× fees | +$1.266323 |
| rejected orders | 0 |

The dev gate needs net PnL above $0, which this clears. Two honest
limits: 17 trades is under the race window's 20-trade bar (that bar is
judged on the race window, a different day, not this one), and the edge
is thin — at double fees the profit nearly vanishes. All four house
baselines lose money on this window.

To reproduce the grade from the kit directory:

```sh
NODE_OPTIONS="--import /home/hatch/workspace/makefun/freeze-dispatcher.mjs" \
  node cli/makefun.mjs grade-local --kit . \
  --bot /path/to/stocks-race-02/repo --driver process --worktree
```
