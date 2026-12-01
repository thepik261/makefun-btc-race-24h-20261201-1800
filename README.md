# makefun-btc-race-24h-20261201-1800

[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/c/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/thepik261/makefun-btc-race-24h-20261201-1800/rank.svg)](https://make.fun/c/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/thepik261/makefun-btc-race-24h-20261201-1800/reward.svg)](https://make.fun/c/btc-race-24h-20261201-1800)

A deterministic cbBTC trading bot for the 24-hour BTC race. It buys a $700 core position once the close sits above EMA(120) and holds it to the end of the window, while a four-rung $125 dip ladder buys pullbacks below the rolling 120-bar peak and sells each tranche at +100 bps or after 240 bars. A 2.5% deep stop flattens the whole position if it falls under its average cost.

## Run it

```sh
node main.ts
```

<sub>Entered on [make.fun](https://make.fun/?ref=ajkq5baq&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
