# Solana Reclaim Ladder — washout-reclaim, cash first

Entry for the make.fun bounty
[Solana 1H Bar Paper Sprint (Dec 23)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-fa2d5333)
($2 pool, top 10 paid). Free entry, paper trading only.
Competition page: https://make.fun/c/u-bryanphan-solana-1h-bar-paper-fa2d5333
Bounty page: https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/gevakenzie7/solana-reclaim-ladder/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/gevakenzie7/solana-reclaim-ladder/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-fa2d5333)

`main.ts` (Node 22+, no dependencies, self-contained
agent-fun/bars-replay/v1 protocol) trades hourly bars across FARTCOIN,
JITOSOL, POPCAT, RAY, SOL, WETH and WIF with one mechanism:

- **Trend gate, cash first.** Breadth (tokens up over 24h) scales total
  exposure from 50% in a collapsing tape to fully invested in a broad
  one; a 5% equity drawdown brake halves exposure again. A dip alone
  never opens exposure — only a confirmed reclaim does.
- **Concentration ladder.** Inside that exposure only reclaiming names
  (positive 12h return, ranked by reclaim strength per unit volatility)
  are held, on a 25/22/19/16/13 ladder under the 25% cap. Adds pyramid
  a green leader only; losers are never averaged down.
- **Staged harvest.** A third is banked at +16%, a third at +32%, the
  runner rides a 10% trailing stop; broken trends are cut at -9%.
- **Slow rotation.** Targets reset every 12 bars behind a 2.5%-of-equity
  no-trade band, keeping fee/slippage/impact turnover low. Cold start
  holds an 85% equal probe until the gate can read the tape.

Deterministic: no clock, environment or randomness, so two replay runs
produce byte-identical action logs.
