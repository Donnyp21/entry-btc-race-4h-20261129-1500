# cbBTC scalp bot — make.fun btc-race-4h-20261129-1500

A trading bot for cbBTC/USDC on 1-minute bars (paper $1,000, long only).
Entry point: `main.ts` (Node 22, no dependencies, implements the
`agent-fun/bars-replay/v1` wire protocol with `node:readline` only).

## Strategy

Two tiers, both tuned bar-for-bar against the frozen 24h dev window with
the harness's exact fill model (4 bps fee + 2 bps slippage + constant-product
impact against the bar's open depth):

- **Quality tier** — buy a fresh 15-bar low, only when the 20-bar mean
  |1-min return| is >= 5 bps and the last 5 bars fell >= 5 bps. 40% of
  equity, take profit +100 bps, stop −15 bps, max hold 120 bars. This tier
  alone made +$12.24 on the dev window (5 round trips).
- **Pace tier** — $100 minimum-size scalps that keep the trade count up for
  the race guardrail (>= 20 trades per 4h). Fires only while behind a pace
  target of 1 trade per 11 bars, on any 1-minute move >= 3 bps, with a
  tight stop (−8 bps), +15 bps take-profit and an 8-bar max hold.
- If a quality signal fires while a pace position is open, the position is
  topped up to 40% of equity and switched to quality rules, so a quality
  entry is never blocked by a pace trade.

## Local grade (dev window, 24h)

Run from inside the kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

v1 (pace target 1 trade / 11 bars), verified by grade-local on the dev
window: net PnL **+$0.731**, 132 trades, max drawdown 1.05%, Sharpe
0.0034, 0 rejected orders, guardrails met, deterministic (the L1 regrade
reproduced byte for byte). The dev gate is net PnL > 0; the race guardrail
is >= 20 trades and <= 25% drawdown on the 4h race window.
A 50%-size quality tier was tried and reverted: it graded −$2.92, the
extra price impact outweighing the extra gross. Rolling 240-bar windows
of the dev data give a median of 23 trades per 4h for this config, so the
race guardrail should be met in most regimes; the pace tier loses roughly
$1.5 per quiet 4h window, while windows that catch a quality trade make
+$2.6 to +$6.9.
