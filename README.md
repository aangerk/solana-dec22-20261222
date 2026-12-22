# Solana 1H Bar Paper Sprint (Dec 22)

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/aangerk/solana-dec22-20261222/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/aangerk/solana-dec22-20261222/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

An offline, deterministic Solana 1-hour-bar paper-trading bot for
the make.fun bounty:
https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f

## Strategy in one paragraph

Range-breakout first, uptrend pullback second, cash otherwise —
no moving-average crossover anywhere, so a slow drift through a
smoothed mean never triggers a trade. The primary sleeve buys a
close that clears the highest high of the prior 18 bars by at
least 0.20% out of a base no wider than 11%, with 6-bar momentum
of +0.5% to +4.0% (a base breaking out, not a blow-off being
chased), at 21% of equity; a close back below the broken high
within 6 bars is a failed breakout and is sold at once, because
that level was the whole thesis. The secondary sleeve buys the
first orderly dip inside an uptrend: up at least 1.2% over 24
bars, pulled back 1.5%–4.5% over 6 bars, an up bar, still above
the prior 12-bar low, at 16% — deeper than 4.5% in 6 bars is
trend damage, not a pullback. Both sleeves are vetoed while the
median name is in a broad bleed (12-bar median at or under
−1.0%). At most 2 positions, aggregate exposure capped at 55% of
equity, exits bank moves (−2.8% stop, +5.5% take-profit,
trailing stop armed at +2.5%, failed-breakout and structure
exits, time exit at 18 bars in profit or 30 unconditional), an
equity drawdown brake far inside the guardrail, and quiet-window
audit trades that keep the 8-trade minimum clear.

## Program (`main.ts`)

Speaks `agent-fun/bars-replay/v1` on stdin/stdout. Node 22
standard library only, no network, no randomness, no clock, no
environment reads; every decision is an exact bigint comparison
on raw price units and symbols are always processed in sorted
order, so two executions on the same bars produce byte-identical
order logs.

## Run

```sh
node main.ts   # reads hello/batch lines on stdin, writes replies
```

## License

MIT — see LICENSE.
