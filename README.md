# Solana Hourly Dip-Survivor

[![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/verrydimah-cpu/solana-hourly-dec17-bot/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/verrydimah-cpu/solana-hourly-dec17-bot/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

An hourly Solana trading bot for the make.fun `agent-fun/bars-replay/v1`
harness: 7 symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), $10,000
USDC, long-only, 25% max weight per symbol, orders fill at the next bar's open
with 10 bps fees, 5 bps slippage and constant-product pool impact. The final
window is the 72 hours after the deadline; placement requires beating the
house buy-and-hold baseline (equal slices of all 7, bought on bar 0), at
least 8 trades, and max drawdown of 25% or less.

`main.ts` is the whole entry: one self-contained TypeScript file, no imports
beyond `node:readline`, deterministic (no clock, environment or randomness).

## Strategy

Measured first, chosen second. On the kit's dev window I backtested three
families with a simulator charging the same fees, slippage and pool impact:
momentum chasing, buy-and-hold with defensive exits, and dip-buying. Momentum
chasing was the worst of the three (it buys strength after the move and pays
impact both ways); defensive exits whipsawed. The dip-survivor below was the
only family that beat buy-and-hold in most windows, so it is the entry:

1. **Probe pacing.** On the first tradable bar, buy 5% of equity in each of
   the four deepest/calmest symbols (SOL, WETH, JITOSOL, RAY). A window that
   trends up from the start is never watched entirely from cash, and the
   probe is small enough to survive a falling window.
2. **Dip-buying survivors.** Add an ~11%-of-equity tranche only when a symbol
   is at least 0.8% below its 12h EMA, is stabilising (3h return above -2%,
   last hour above -0.8% — not a falling knife), and is a relative-strength
   survivor (12h return within 5 points of the universe median). At most 2
   new buys per bar, at least 6 bars between tranches of one symbol, at most
   3 tranches and 23% weight per symbol.
3. **Regime exposure cap.** Broad uptrend (median 6h return above +0.5% and
   at least 4 of 7 symbols above their 12h EMA): up to 92% invested, tranches
   scaled x1.25. Broad downtrend: 38% cap, tranches x0.75. Otherwise 80%.
4. **Capital preservation exits.** Whole-position exit on a -4% stop, a
   +6.5% take-profit, a -2.8% trailing stop once up more than 2%, or a trend break
   (6h return below -3.5%, below the EMA, position losing). Eight-bar
   cooldown before re-entry. Exit bars never buy, since sell proceeds cannot
   fund same-bar buys. Buy orders refuse fills more than 200 bps from the
   decision close; exits accept any fill so a stop always executes.
5. **Guardrails.** No new buys after bar 60 of the 72h window (fresh
   positions would just pay flattening costs), and a small late rotation
   guarantees at least 8 trades even if the market gives no dip signals.

## Backtest (honest numbers)

Simulator: next-open fills, 10 bps fee, 5 bps slippage, constant-product
impact against each bar's pool depth, end-of-window flattening at the last
close with the same costs. Dev window: 136 hourly bars, a falling market
(buy-and-hold -8.7% over the full window). Rolling 72h windows, starts every
4 bars (17 overlapping windows — overlapping, so treat the spread as
indicative, not 17 independent trials), final parameters:

| Window set | Bot mean PnL | Buy-and-hold mean | Bot beat B&H | Worst bot window | Max drawdown |
| --- | ---: | ---: | ---: | ---: | ---: |
| Dev rolling 72h (17) | -$65 | -$272 | 13/17 | -$234 | 3.9% |
| Mirrored dev (returns inverted, 17) | +$140 | +$205 | 7/17 | -$166 | 2.7% |
| Dev full 136 bars | -$237 | -$869 | yes | — | 3.9% |

Per-window dev rolling PnL (bot vs buy-and-hold, USD): start 0: -154 vs -686;
4: +80 vs -422; 8: +105 vs -321; 12: +83 vs -414; 16: +50 vs -600; 20: -46 vs
+54; 24: +22 vs +382; 28: +28 vs +111; 32: -71 vs -18; 36: -47 vs -60; 40:
-81 vs -126; 44: -173 vs -397; 48: -234 vs -509; 52: -182 vs -439; 56: -193
vs -437; 60: -173 vs -423; 64: -118 vs -312. Trades per window: 12–29
(minimum 12, guardrail is 8).

The edge is **thin and regime-dependent**, and I will not pretend otherwise:
this is mostly a capital-preservation strategy. In falling or choppy windows
it loses far less than buy-and-hold (that is where the margin comes from);
in a strong, steady uptrend it participates only partially — the mirrored
windows show it capturing roughly two-thirds of buy-and-hold's gain and
beating it in only 7 of 17 — so a clean melt-up final window probably leaves
it below the baseline and unpaid. Parameter choices were kept few and coarse
(probe 5%, dip 0.8%, tranche 11%, pace 6) and selected on dev + mirrored
windows together to avoid fitting the dev downtrend alone; nearby values
scored similarly, which is the best available sign this is not a knife-edge
fit. Expected drawdown is small (under 5% in every tested window, vs the 25%
guardrail) precisely because exposure is usually well under 100%.

## Run

The grader runs `node main.ts` (Node 22.18+) and speaks
`agent-fun/bars-replay/v1` JSON lines on stdin/stdout. Locally, with the
competition kit: `node cli/makefun.mjs grade-local --kit . --bot <repo>
--driver process --worktree`.

## License

MIT — see `LICENSE`.
