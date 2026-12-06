# STRATEGY.md — how this bot decides

## The game

The bot starts with 1.0 BTC of paper money and trades ETH, SOL and RAY
against BTC on 15-minute candles (288 steps, Dec 11–14). Each step sends one
candle line per asset, in the order ETH, SOL, RAY, and the bot must answer
each line before the next is sent. A buy or sell is 20–100% of total holdings
E (BTC balance + positions at latest close) and fills at the next candle's
open with a 0.3% fee. Score = final BTC × (1 − worst drawdown), so a 2%
drawdown costs exactly as much as 2% of final BTC. The bot is scored on a
future real-market window it has never seen.

## The core idea

On 15-minute alt/BTC candles, one-candle moves are mostly noise — the
practice window's lag-1 return autocorrelation is negative for ETH and SOL,
which is why the kit's 1-candle momentum baseline scores 0.62 (it churns
440 times and pays the fee on every flip). Real edge lives at the multi-hour
scale: the practice window's gains came in a sustained ~12-hour rally, while
the first 2.5 days were chop. So the bot trades rarely, only on confirmed
multi-hour trends, and otherwise sits in BTC.

## Entry (all conditions must hold)

Per asset, on each candle close:

1. **Trend:** fast EMA(8) above slow EMA(32).
2. **Short momentum:** the return over the last 8 steps (2 hours) above
   +1.9%. A 2-hour move of that size is ~2σ of noise, so it filters chop.
3. **Long filter:** the return over the last 64 steps (16 hours) above
   −2%. This is the downtrend guard: in a sustained slide the 16-hour
   return is deeply negative and the bot stays out entirely.
4. **Warm-up:** at least 64 closes seen (the long filter needs history).
5. **Not too late:** no new buys after step 276 — a buy that late cannot
   earn back its two 0.3% fees before the final liquidation.
6. **Cooldown:** at least 8 steps since this asset's last exit.
7. **Room:** total alt exposure (filled positions + buys still waiting to
   fill) below 100% of holdings.

When all hold, it buys a **staged size** of total holdings in that asset:
**50%** for the first position in a fresh book, **25%** for each additional
position (positions still waiting to fill count, so two signals on the same
step size 50/25/25). The point is breadth: with flat 50% sizing the book
filled up on the first two signals and a third asset's rally leg was
missed entirely — on the practice window SOL gained ~7% from step 230 to
the close while the book sat full on RAY + ETH. One open position per asset
at most, so the book holds at most three positions (50/25/25, 100% cap).

## Exit (any one triggers)

- **Trend flip:** fast EMA falls back below slow EMA.
- **Momentum fade:** the 8-step return drops below −5%.
- **Stop-loss:** price falls 3% below the entry fill.
- **Trailing stop:** price falls 5% below the highest close since entry.

Exits are always **sell 100%** of the position. That also keeps the bot's
internal ledger exact: a full sale re-syncs the tracked position to zero,
so no rounding drift accumulates across trades.

## Bookkeeping

The bot receives no balance or position information — only candle lines. So
it mirrors the replay engine exactly (BigInt, same floors) from its own
decisions and the opens/closes it has seen: balance, positions, pending
orders, total holdings E. A buy is only issued when its spend plus pending
buy spends fit inside the tracked BTC balance, so the replay never rejects
it for insufficient funds. A pending order is applied when the asset's next
line arrives (fill at that candle's open); if the next line is later than
one step, the order was rejected and is dropped.

## Risk controls, in one line

Big size on the first position (50%), smaller (25%) on additional ones so
all three assets can be held, only on strong confirmed trends, with a
stop-loss and a trailing stop on every position, a long-trend filter that
keeps it in cash through sustained slides, and no late-window entries.

## Practice-window results (Dec 1–4, 288 steps)

Measured with a lockstep replay harness built on the kit's own grader
source (sim/btc-ledger/ledger.ts + dataset.ts, imported directly): the
harness reproduces the kit baselines exactly (hold 1.0000, momentum
0.6209), so the numbers above are the grader's arithmetic, not a
re-implementation.

| entry | score | final BTC | worst drawdown | trades |
| --- | --- | --- | --- | --- |
| this bot | **1.0580** | 1.0813 | 2.15% | 5 |
| momentum baseline (kit) | 0.6209 | 0.7880 | 21.20% | 440 |
| hold (never trades) | 1.0000 | 1.0000 | 0% | 0 (ineligible) |

The 5 practice trades: RAY buy at step 118, sold flat at 161; RAY buy at
228, ETH buy at 230 and SOL buy at 230 (25% each for the two late signals,
after the staged-sizing revision — the flat-50% version missed SOL and
scored 1.0580 with final 1.0806, drawdown 2.09%, 4 trades), all three held
through the rally to the final liquidation. The first (choppy) half of the
window cost ~1%, the rally half gained ~6%.

Stress test — the same window with prices inverted (a mirror-image down
market): score **0.9867**, final 0.9947 BTC, drawdown 0.80%, 2 trades. The
bot loses little when the market falls, because the long filter blocks most
entries and the stops cut the rest. Two runs give byte-identical decisions;
wall time is ~0.4 s of the 300 s budget.

## Honest caveats

- The practice window is one 3-day sample and it rose ~8%. The final
  window is different days; a practice score is not a promise. Parameters
  were chosen from broad plateaus (neighbouring values score within ~0.5%),
  not from a sharp peak, and the design was checked on both halves of the
  window and on the inverted window before shipping.
- If the final window has no multi-hour uptrend at all, the bot may trade
  once or twice and finish near 1.0 — that is the intended behaviour, not a
  bug: in a flat or falling market, not losing is what ranks.
- The bot never uses high/low (information only), volume (always 0), or
  anything outside the candle lines it is sent.
