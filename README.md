# CMC Alpha Terminal: Anna AI OS App

[![Install on Anna OS](https://img.shields.io/badge/Anna%20OS-Install%20App-7c3aed?style=for-the-badge)](https://anna.partners/apps/cmc-alpha-terminal)
[![Schema](https://img.shields.io/badge/schema-v2-blue)](https://anna.partners/developers/apps/app-manifest)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

![CMC Alpha Terminal](assets/cover.png)

A crypto market workstation for **Anna AI OS** that runs on its own. All analytics are computed
locally by the bundled `cmc-screener` executa from live, public, keyless market data. Anna's
language model is optional: it can explain numbers already on screen, and nothing depends on it.

## What changed in 1.2.0

The earlier versions shipped sample fixtures and an optional CoinMarketCap Pro key. Without
the key, many screens showed simulated numbers. Version 1.2.0 removes all of that:

- Every figure comes from **CoinGecko** (spot prices, market caps, global totals) or
  **Hyperliquid** (perpetual funding, open interest, daily candles, L2 order books).
  Neither needs an API key.
- When a source is down or a coin isn't covered, the panel says so and offers a retry.
  It never falls back to invented data.
- AI commentary is a separate, optional button. It receives only the numbers already loaded
  and is told not to invent any.

## Features (no AI required)

| Tab | What you get | How it's computed |
|---|---|---|
| 1 Momentum | Top 100 coins ranked by a blended score, with filters, custom weights and CSV/JSON/Markdown export | 0.6·R24h + 0.4·R7d, scaled by volume and log market cap. The displayed 0–10 score is z-scored against the coins that pass your filters. An optional BTC-beta-neutral mode is available. |
| 2 Volatility | Regime per coin | Parkinson high-low estimator over the last 14 daily candles. Compression < 2.5%/day, trending ≤ 5%/day, expansion above that. |
| 3 Liquidity | Turnover tiers | 24h volume ÷ market cap. Deep ≥ 5%, liquid ≥ 2%, thin below that. |
| 4 Diagnostic | 1-year chart with benchmark overlay, realised risk, live order book, market-order impact for $5k–$500k | Daily log returns. VaR = 1.645 × daily σ. Beta is OLS on BTC returns. Impact comes from walking the Hyperliquid L2 book. |
| 5 Correlation | Correlation matrix and BTC beta | Pearson correlation of daily log returns over 60 days |
| 6 Risk parity | Funding per 8h and per year with crowding flags, plus inverse-volatility weights and portfolio VaR | Hourly funding × 8 and × 8,760. Crowded longs ≥ 30%/yr, crowded shorts ≤ −10%/yr. VaR comes from the sample covariance. |
| 7 Stat-arb | Pair cointegration test and a scan of the largest perp-listed coins | Engle-Granger: OLS of log prices, then ADF(1) on the spread, with MacKinnon (2010) critical values. Also reports the OU half-life and spread z-score. |
| 8 Ask AI | Optional plain-English commentary | Anna `llm.complete`, given only the loaded numbers |

Data is cached in the executa for 30 seconds to 10 minutes, and tabs load only when you open them.

## Architecture

```
anna-cmc-terminal/
├── manifest.json            # Anna app manifest (schema 2): permissions, view, tool grant
├── app.json                 # Store listing
├── bundle/                  # Static SPA loaded by the Anna host
│   ├── index.html
│   ├── app.js               # UI; calls the executa via anna.tools.invoke
│   └── style.css
├── executas/cmc-screener/   # Python executa, JSON-RPC 2.0 over stdio
│   ├── cmc_plugin.py        # describe / invoke / health; one tool, "screener", with 14 actions
│   ├── market_data.py       # CoinGecko + Hyperliquid client (stdlib urllib, TTL cache)
│   ├── quant.py             # Parkinson, OLS, ADF, half-life, correlation, VaR
│   └── executa.json         # Binary distribution manifest (dist/ is built by CI)
├── tests/
│   ├── test_cmc_plugin.py   # Executa tests over a recorded real snapshot (tests/fixtures)
│   └── e2e/                 # Browser tests: real executa + fake Anna SDK + Chromium
└── .github/workflows/build-executa.yml   # Builds and smoke-tests the frozen binaries
```

The executa has no runtime dependencies beyond the standard library. `certifi` is bundled into
the frozen binaries only, for CA certificates.

The screener's actions are `momentum`, `volatility`, `liquidity`, `breadth`, `quote`, `funding`,
`risk_parity`, `neutral_alpha`, `pairs_arbitrage`, `pairs_scan`, `l2_depth`, `history`,
`correlation` and `risk`.

## Development

Prerequisites: Node.js 22+, Python 3.10+, [`uv`](https://docs.astral.sh/uv/), and the Anna CLI
(`npm install -g @anna-ai/cli`).

Executa tests (offline, against the recorded snapshot):

```bash
uv run --no-project --with pytest python -m pytest -q tests
```

Browser tests (the real executa behind a fake Anna SDK, covering failure, rejection, missing-host
and missing-LLM cases):

```bash
npm install -g playwright && npx playwright install chromium
```

```bash
NODE_PATH=$(npm root -g) node tests/e2e/run_e2e.mjs /tmp/cmc-shots
```

Live stdio smoke test (hits the real APIs):

```bash
uv run --no-project --with certifi python scripts/run_local_smoke.py
```

Validate and run in the Anna dev shell:

```bash
anna-app validate --strict
```

```bash
anna-app dev
```

## Releasing

1. Bump the version in `app.json`, `executas/cmc-screener/executa.json`,
   `executas/cmc-screener/market_data.py` (`VERSION`), `bundle/app.js` (`APP_VERSION`) and the
   two `v1.2.0` labels in `bundle/index.html`. Then regenerate the store images with
   `NODE_PATH=$(npm root -g) node tests/e2e/store_shots.mjs` and
   `uv run --no-project --with pillow python scripts/generate_store_covers.py`.
2. Push to `main`. The **Build Executa** workflow builds the four platform binaries, smoke-tests
   them against the live APIs, and attaches them to the `v<version>-binaries` release.
3. Download those archives into `executas/cmc-screener/dist/`. The directory is gitignored, and
   `executa.json` points at it.
4. Run `anna-app validate --strict`, then `anna-app apps publish`. Open the app in the Anna
   Developer Console and check that every tab loads live data before you submit it for review.

## Privacy

The app sends no personal data anywhere. The executa makes anonymous requests to
`api.coingecko.com` and `api.hyperliquid.xyz` for public market data. The UI keeps only your
screener preferences (weights, last tab, last inspected coin) in the app window's local
storage, and "Clear Saved Settings" in Data Sources & Settings removes them. When you press an
"Ask AI" button, the numbers on that tab go to Anna's language model.

Not investment advice. The app does not connect to wallets or place trades.

## License

MIT License. Authored by Ishant Panchal.
