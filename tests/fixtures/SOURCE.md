# Test fixtures

A real snapshot recorded on 2026-12-14 from the two public, keyless APIs the
executa uses. Tests load these files instead of the network so they are
deterministic. The app itself never reads them.

- `cg_markets.json`: CoinGecko `/api/v3/coins/markets` (top 50 by market cap,
  with the 7-day sparkline thinned to every 6th hourly point).
- `cg_global.json`: CoinGecko `/api/v3/global`.
- `hl_meta.json`: Hyperliquid `info` `metaAndAssetCtxs` (funding, open interest).
- `hl_l2_BTC.json`: Hyperliquid `info` `l2Book` for BTC.
- `hl_candles_*.json`: Hyperliquid `info` `candleSnapshot`, 1-day candles, 365 days.
