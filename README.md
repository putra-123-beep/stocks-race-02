# Stocks Race — pullback bot (stocks-race-24h-20261202-0400)

Bot trading 4 xStocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute Raydium CLMM bars,
$1,000 paper money, long only. Entry: stocks-race-24h-20261202-0400
(pot $100, 50 paid places, entries close 3 Dec 11:00 WIB, live race 3–4 Dec).

## Strategy (v3 — tuned on this edition's dev window, walk-forward checked)

- CORE: buy the first token whose close is 60 bps under its trailing
  15-minute high on TWO consecutive bars, TP +130 / SL -80, up to 3 positions
  at 33% of equity. Entries only during the NYSE session (bar 630–1020).
- CATCH-UP (trade-count insurance): from bar 720, while fewer than 16 filled
  orders have been seen, switch to churn mode: dip 20 bps (2-bar confirmed),
  TP +60 with a HALF-SELL at +40, SL -80, up to 4 positions at 25% of equity,
  up to 2 buys per bar, entries until bar 1300. The race ranks every entry
  under 20 filled orders below every entry that meets the bar.
- Fallback: no trade by bar 1080 -> buy the strongest token once, hold to end.
- A sell the market refuses is retried on the next bar (exit signals latch).
- Max 40 round trips, no new entries after bar 1300.

## Verification (kit grader, grade-local --driver process, L1 regrade byte-for-byte)

| window | net PnL | trades | win rate | maxDD |
| --- | --- | --- | --- | --- |
| Dev, 1 Dec (this edition) | **+$5.46** | 17 | 71.4% | 0.70% |
| Dev, 30 Nov (prev. edition) | **+$6.63** | 21 | 77.8% | 0.85% |

The v2 bot from the 1 Dec edition graded -$6.19 on this dev window, so v2 was
NOT reused as-is: 48 parameter variants were graded on the kit (sweep log in
the build folder), v3 is the winner. Honest limit: 17 trades on the dev window
is under the race window's 20-trade bar — the bar is judged on the race window
(a different day), where v3 cleared 21 trades on the 30 Nov window. All house
baselines lose -$36..-$65 on this dev window; buy-and-hold makes +$1.96.

## Files

- `main.ts` — the bot (Node 22, stdlib + vendored kit SDK shim only).
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's SDK shim.
- `LICENSE` — MIT.

## Verification

Grade locally with the edition kit before submitting:

```
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process
```

Dev gate: net PnL on the published dev window (1 Dec 04:00 → 2 Dec 04:00 UTC)
must be above $0, and the race window needs ≥ 20 filled orders with maxDD ≤ 25%.
