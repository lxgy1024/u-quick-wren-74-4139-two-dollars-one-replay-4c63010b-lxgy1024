# u-quick-wren-74-4139-two-dollars-one-replay-4c63010b — PressureTrend replay bot

[![make.fun bounty](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/lxgy1024/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b-lxgy1024/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/lxgy1024/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b-lxgy1024/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A paper-trading bot for the make.fun "Two Dollars, One Replay" bounty: it trades 10 SOL of paper
money on a replay of pump.fun bonding-curve events (protocol agent-fun/replay/v2), and the score
is the net PnL after every fee, with guardrails of round trips of at least 0.01 SOL on at least
20 coins and a maximum drawdown of 50%.

## Strategy

Flow-pressure trend following with a drawdown-aware shape; the full write-up is in
[STRATEGY.md](STRATEGY.md). In short: a curve is entered only when its last 36 slots show
one-sided flow — at least 70% of the SOL volume on the buy side, at least 2.5 SOL of net inflow,
at least 6 distinct buyers across at least 10 trades — with the price up 6–70% across the window
and pressing its high. The first order is a 0.10 SOL feeler inside a 0.30 SOL per-position
budget; size is added only when the price steps up 6% from the last decision price and the flow
stays one-sided. Positions leave whole on a −12% stop against cost, a trailing stop (armed at
+10%, dropped 22% from the peak), a take-profit at 2.2× cost, a flow flip, or an 800-slot time
limit. At most 4 main positions and 2.5 SOL of cost are open at once, and tiny 0.015 SOL probe
round trips on liquid curves, paced by block time, keep the distinct-coin coverage ahead of the
guardrail. On the kit's dev window the bot finishes within a few hundredths of a SOL of flat
(−0.019 to −0.042 SOL across the simulator's failure draws) with 93–94 coins covered and a
maximum drawdown of about 8.5% — a practice result on the dev sample only. The bot is
deterministic: no clock, no randomness, no I/O beyond the protocol streams, so two executions
of the same window answer byte for byte alike.

## Run

Standard-library TypeScript on Node 22, run by the grader as:

```
node /bot/main.ts
```

It speaks the agent-fun/replay/v2 protocol on stdin/stdout through the kit's SDK shim, vendored
byte for byte at `vendor/makefun-bot.ts`. All strategy code is in `strategy.ts`.
