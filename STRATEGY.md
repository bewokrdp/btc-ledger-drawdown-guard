# Strategy: mirror the ledger, guard the drawdown

## What the bot does

The score is `final BTC × (1 − worst drawdown)`. That product punishes two
things equally: finishing with less BTC, and letting equity dip far below its
peak at any point. A bot that simply holds altcoins through a 10% alt/BTC
selloff loses twice — once on the final balance, once on the drawdown. A bot
that trades every 15-minute wiggle loses to the 0.3% fee on every fill and to
whipsaw. This bot does neither: it holds a diversified alt position through
uptrends and steps aside, as a whole portfolio, when the portfolio itself
breaks down.

## The three rules

1. **Mirror the ledger exactly.** The bot tracks its own BTC balance, each
   position's quantity, pending fills and latest closes, all in integers
   (BigInt). Total holdings `E` is the BTC balance plus every position valued
   at its latest close — the same number the grader computes. A running peak
   of `E` is kept per excursion; the peak resets while the bot is flat in
   cash, so each new position gets its own peak and a stop-out cannot lock
   the bot out. The mirror was verified to match the grader's engine to the
   pBTC on the practice window (zero drift over 288 steps).
2. **Buy 25% of holdings in each asset.** On each asset's first line the bot
   buys 25% of total holdings, so it starts at most 75% invested with 25%
   cash. A buy is placed only when the mirror says the spend fits in the BTC
   balance less the buys still waiting to fill (with a 1% safety margin), so
   a buy is never rejected for insufficient funds. After a stop-out, an asset
   is re-entered (25%) when its fast EMA (6 closes) is above its slow EMA
   (24 closes), after a 4-step cooldown.
3. **Sell everything on a confirmed portfolio breakdown.** When `E` falls
   2.5% below its excursion peak at two consecutive step-ends, the bot sells
   100% of every held asset (fills at the next opens). The guard is on the
   portfolio, not on single assets, so one asset's noise dip does not trigger
   an exit, but a broad alt/BTC selloff exits all three at once. Requiring
   two consecutive step-ends keeps a single bad 15-minute bar from stopping
   the bot out of a rally.

## What it deliberately does not do

- No price levels, no asset-specific thresholds, no time-of-day rules, and
  nothing fitted to the practice window's prices. The practice leaderboard's
  top entries (score 1.4295) are fixed trade schedules computed with
  hindsight on the public practice data — a dynamic program over the same
  candles reaches a maximum final BTC of 1.4373, so 1.4295 is essentially
  the hindsight optimum and cannot repeat on the unseen final window. This
  bot is causal: every decision uses only candles already received.
- No leverage, no shorting, no model calls, no network, no clock, no
  randomness. Two runs on the same candles give byte-identical answers.
- No per-candle momentum chasing: the house momentum baseline scores
  0.6209 on the practice window (final 0.788 BTC, 21.2% drawdown, 440
  trades) because it buys every up candle and sells every down one.

## Backtests (practice window, 2026-12-01–04, 288 steps, exact grader engine)

| Bot | Score | Final BTC | Worst drawdown | Trades |
| --- | --- | --- | --- | --- |
| This bot | **1.0415** | 1.0613 | 1.86% | 3 |
| Buy-and-hold 33% each asset | 1.0544 | 1.0809 | 2.45% | 3 |
| House momentum baseline | 0.6209 | 0.7880 | 21.20% | 440 |
| Hold (never trade) | 1.0000 | 1.0000 | 0.00% | 0 — takes no prize |

## Robustness (same bot, no parameter changes)

The final window (2026-12-11–14) is recorded after entries close, so the
practice window is only one possible regime. The bot was also run on
synthetic regimes built from the practice data:

| Regime | Score | Final BTC | Worst drawdown |
| --- | --- | --- | --- |
| Practice (alt rally) | 1.0415 | 1.0613 | 1.86% |
| Mirrored (alt selloff, same volatility) | 0.9520 | 0.9816 | 3.01% |
| Shuffled returns (choppy, 3 seeds) | 1.0433 – 1.0514 | 1.0613 | 0.93–1.70% |
| Dip-then-rally (V-shape) | 1.0353 | 1.0616 | 2.48% |
| Rally-then-dip (inverted V) | 0.9516 | 0.9812 | 3.01% |
| Rally amplified ×1.5 | 1.0660 | 1.0963 | 2.77% |
| Selloff amplified ×1.5 | 0.9363 | 0.9793 | 4.39% |

For comparison, buy-and-hold scores 0.8231 on the mirrored selloff and
0.7491 on the amplified selloff. The guard costs about 1.3 points of score
in a rally (1.0415 vs 1.0544) and saves about 13–19 points in a selloff.
Parameters were chosen for the best average and worst case across this
battery, not for the best practice score: 30–33% sizing scores slightly
higher on the practice window but materially worse in selloffs.

## Limits and honest caveats

- The final window is unseen. If it is a steady alt rally, buy-and-hold
  entries will score slightly higher than this bot. If it is a selloff or
  choppy, this bot should score materially higher than them. Nothing here
  guarantees a paid place: 6,714 entries were in at last check (8 Dec 2026),
  and only three places pay.
- The bot needs at least one filled trade to be prize-eligible; it makes
  three buys on its first three lines, so that bar is met immediately.
- Fills happen at the next candle's open, so the guard exits one to two bars
  after a breakdown is confirmed. A gap down larger than the guard between
  closes is not protected.
- If an asset has no candle at a step, its pending order is dropped as
  rejected and the bot re-enters on its next line; the ledger mirror stays
  exact because no fill happened.
