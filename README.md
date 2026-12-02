# Stock Race Dip-Buy Bot

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/muhamadfajar160299-ctrl/makefun-entry-stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/muhamadfajar160299-ctrl/makefun-entry-stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A dip-buy mean-reversion bot for the [make.fun stocks race](https://make.fun/bounty/stocks-race-24h-20261202-0400): it trades NVDAx, QQQx, SPYx and TSLAx (tokenized US stocks on Solana Raydium CLMM pools) minute by minute against USDC, starting from $1,000 of paper money. The entrypoint is `main.ts` (Node 22, standard library only, no network, no wall clock, fully deterministic).

## Strategy

The four pools move slowly — 1-minute noise is 1–9 bps and the real moves are multi-hour swings (NVDAX swung 580 bps across the dev window). A 1-minute scalp cannot pay the ~33 bps round-trip cost (10 bps fee + 5 bps slippage each way, plus pool impact), so this bot buys genuine dips against a slow reference and lets winners run:

- **Entry:** a symbol's close falls below its 120-bar simple average by more than a per-symbol dip threshold, scaled to that symbol's volatility: NVDAX 80 bps, TSLAX 60 bps, QQQX 35 bps, SPYX 20 bps.
- **Staged buys:** up to 3 tranches of $100 per symbol; each new tranche only when the price has fallen a further 20 bps below the last buy. Never all-in on one dip.
- **Exit:** a trailing stop 60 bps below the highest close since entry, taken only while the position is in profit — so a dip-buy rides the recovery instead of being capped at the average. A hard stop-loss 300 bps below average cost caps a dip that keeps falling.
- **Risk:** positions never exceed $300 per symbol (30% of equity), far under the 50% cap. No trend chasing, no leverage, no shorts.

All money math is exact `BigInt` integer math. Every decision is a pure function of the bars, fills and account the harness sends.

## Dev-window grade (frozen 24h window, `grade-local`)

| Metric | Value |
| --- | --- |
| Net PnL | **+$3.192611 USDC** (dev gate: > $0 — passes) |
| Trades | **29** over 3 symbols (guardrail: ≥ 20 — passes) |
| Max drawdown | **0.89%** (guardrail: ≤ 25% — passes) |
| Fees paid | $4.005204 USDC |
| Win rate | 41.7% |
| Rejected orders | 0 |
| Determinism | L1 regrade reproduced byte for byte |

## Grade locally

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --worktree --driver docker
```

## License

MIT
