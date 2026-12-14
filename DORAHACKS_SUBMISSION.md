# DoraHacks BUIDL Submission: CMC Alpha Terminal for Anna AI OS

**Hackathon Portal:** [Anna AI App Builder Program on DoraHacks](https://dorahacks.io/hackathon/anna-ai-app-builder-program/detail)  
**Program Pool:** Up to $80,000 USD Monthly Builder Grants (up to $6,000 launch boost per app)  
**Target Category:** Data & Analytics / Financial Intelligence / AI-Native Apps  
**Submission Timeline:** Open through November 30, 2026  
**Developer:** Ishant Panchal (`Ishant5436` / `ishant.p@somaiya.edu` / Mumbai, India)  
**App Name:** `CMC Alpha Terminal`  
**App ID on Anna OS:** `314` (Live in Anna App Store under `data`)  
**Repository:** [https://github.com/Ishant5436/anna-cmc-terminal](https://github.com/Ishant5436/anna-cmc-terminal)  
**License:** Permissive open-source MIT License  

---

## 1. Project Overview & Tagline
* **App Slug:** `cmc-alpha-terminal`
* **Tagline:** `Institutional Quantitative Crypto Intelligence, Parkinson Volatility Gating & Cross-Sectional Alpha Screener for Anna AI OS.`

---

## 2. Problem Statement
Cryptocurrency traders and quant researchers operating in desktop OS environments suffer from cognitive fragmentation—toggling endlessly across web charting dashboards, order books, and fragmented news feeds. Moreover, retail technical indicators break down in chop regimes because they rely on discrete closing prices and ignore high-low spread variance and liquidity slippage.

Conversational AI assistants without deterministic tool kernels are forced to hallucinate price action and market breadth when prompted by users.

---

## 3. The Solution: CMC Alpha Terminal on Anna AI OS
CMC Alpha Terminal transforms Anna AI OS into an institutional-grade quantitative trading workstation:
1. **Multi-Factor Cross-Sectional Momentum:** Screens liquid crypto pairs using 24h/7d return vectors, volume weighting, and logarithmic market cap rank normalization.
2. **Parkinson Realized Volatility Regimes:** Estimates daily volatility from the high/low range of the last 14 daily candles and labels each coin `COMPRESSION` (< 2.5%/day), `TRENDING` (≤ 5%/day) or `EXPANSION`.
3. **Turnover & Order-Book Impact:** Classifies 24h volume ÷ market cap as `DEEP`, `LIQUID` or `THIN`, and walks the live Hyperliquid order book to price $5k–$500k market orders.
4. **Market Breadth & Dominance Tracking:** Tracks live advance/decline breadth, Bitcoin dominance, and total aggregate market capitalization.
5. **Direct Anna Chat Integration:** One-click transmission of quantitative alpha reports into the active conversational context (`anna.chat.write_message`) for multi-turn LLM reasoning.
6. **Dual Form-Factor Interface:** Responsive glassmorphic UI supporting both desktop multi-pane views and compact mobile sidebars.

---

## 4. Technical Architecture & Safety Invariants

```
+-----------------------------------------------------------------------------------+
|                            Anna AI Operating System                               |
+-----------------------------------------+-----------------------------------------+
                                          | Host API (tools.invoke, chat.write_message)
                                          v
+-----------------------------------------------------------------------------------+
|                        CMC Alpha Terminal (App ID: 314)                           |
|                                                                                   |
|  +-----------------------+ +------------------------+ +------------------------+  |
|  | Multi-Factor Screener | | Parkinson Vol Estimator| | Liquidity Slippage Tier|  |
|  | Cross-Sectional Rank  | | Rolling Log-Spread Max | | Volume/Cap Velocity    |  |
|  +----------+------------+ +-----------+------------+ +-----------+------------+  |
|             |                          |                          |               |
|             v                          v                          v               |
|  +-----------------------------------------------------------------------------+  |
|  | Executa Plugin: bundled:cmc-screener (JSON-RPC 2.0 stdio daemon)             |  |
|  | - Live keyless data: CoinGecko + Hyperliquid public APIs, no fixtures        |  |
|  | - Errors are shown as errors; AI commentary is optional                     |  |
|  +-----------------------------------------------------------------------------+  |
+-----------------------------------------------------------------------------------+
```

- **Runtime Compatibility:** Anna App Schema 2 (`manifest.json`) validated under `@anna-ai/app-schema` v0.22.0.
- **Automated Verification:** executa tests over a recorded real market snapshot (`uv run --no-project --with pytest python -m pytest -q tests`) and a Chromium end-to-end suite (`tests/e2e`).
- **Store Status:** Successfully published and active on the Anna AI OS Store (App ID 314, Ranked #3 in Data).
