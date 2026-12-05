# Strategy — PressureTrend

## What the score rewards

Net PnL in SOL after all fees on a frozen 6-hour window of pump.fun bonding-curve events,
starting from 10 SOL of paper money. A place needs a positive net PnL, round trips of at least
0.01 SOL on at least 20 distinct coins, and a maximum drawdown of at most 50%. Every order pays
the curve's protocol + creator fees (about 1.25% a side) plus a fixed transaction fee, and buys
are capped at 1% of a curve's real SOL reserve per order, so size has to be built in steps and
churn is expensive.

## Entry: flow first, price second

Each curve keeps a rolling tape of its recorded trades. Over the last 36 slots the bot measures:

- **Pressure** — buy SOL divided by total SOL volume. Required: at least 0.70.
- **Net flow** — buy SOL minus sell SOL. Required: at least +2.5 SOL.
- **Breadth** — distinct buying wallets (at least 6) and total trades (at least 10), so one
  wallet washing its own curve cannot fake the signal.
- **Price confirmation** — up between 6% and 70% across the window (below 6% the move has not
  started; above 70% the entry is chasing), and at least 92% of the window's high, so the bot
  buys strength, not a dip inside a dying curve.

Curves younger than 400 slots are skipped (fresh launches are mostly bundled and dumped), and
the real reserve must sit between 2.5 and 80 SOL: deep enough that the 1% order cap allows a
real position, not so deep that the curve is already near completion and out of upside.

## Sizing and exits

- First order 0.10 SOL; add 0.12 SOL each time the price steps 6% above the last decision price
  while pressure stays at or above 0.58 — up to a 0.30 SOL budget per position. False starts
  therefore cost a third of a full position.
- At most 4 main positions open and 2.5 SOL of total cost: a quarter of the bankroll can be
  wrong at once, never all of it. That, plus the per-position stop, is the drawdown control.
- Exits sell the whole position on the first trigger: value at −12% of cost (hard stop), value
  at 2.2× cost (take-profit), a trailing stop armed at +10% that fires 22% below the peak close
  value, a flow flip (net flow negative and pressure under 0.40), or 800 slots held (waived
  while the position is up at least 25%).

These settings were chosen on the kit's dev window with the local simulator: looser gates
(0.62 pressure, 0.8 SOL net flow) lost about 2 SOL there, while this stricter set finished
within a few hundredths of a SOL of flat across the simulator's failure draws, with a maximum
drawdown near 8.5% and 93–94 coins covered. That is a practice result on the dev sample; the
final window is different data.

## Coverage probes

The 20-coin round-trip bar is insured separately from the main book: by block time, the number
of coins with a completed ≥0.01 SOL round trip must track a pace spread over 4 hours toward 26
coins. When it lags, the bot buys 0.015 SOL of a liquid curve (real reserve at least 3 SOL) and
sells it whole as soon as the buy lands. Each probe costs roughly 0.0006 SOL in fees, so full
insurance costs about 0.015 SOL — cheap against the 10 SOL bankroll, and it is spent early,
while liquid curves are plentiful, instead of at the end of the window.

## Determinism

No clock reads, no randomness, no iteration over anything but insertion-ordered maps fed by the
batch stream: two executions of the same window produce identical action logs.
