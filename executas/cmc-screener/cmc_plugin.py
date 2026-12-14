#!/usr/bin/env python3
"""
CMC Alpha Screener: Executa stdio tool plugin for Anna AI OS.

Crypto market screens computed locally from live public data (CoinGecko and
Hyperliquid, no API key): momentum, volatility regimes, liquidity, breadth,
perpetual funding, beta-neutral returns, risk parity with VaR, Engle-Granger
pair tests and order-book depth. No AI is involved, and no value is invented:
when data is unavailable, the call fails with a plain message.

Protocol: JSON-RPC 2.0 over stdio. Methods: describe, invoke, health.
"""

from __future__ import annotations

import json
import math
import sys
import time
from itertools import combinations
from typing import Any, Dict, List, Optional, Tuple

import quant
from market_data import VERSION, DataUnavailable, MarketData

MANIFEST: Dict[str, Any] = {
    "display_name": "CMC Alpha Screener",
    "version": VERSION,
    "description": (
        "Crypto market screens computed locally from live public data (CoinGecko and Hyperliquid, "
        "no API key): momentum, volatility regimes, liquidity, market breadth, perpetual funding, "
        "beta-neutral returns, risk parity with VaR, Engle-Granger pair tests and order-book depth."
    ),
    "author": "Ishant Panchal",
    "homepage": "https://github.com/Ishant5436/anna-cmc-terminal",
    "license": "MIT",
    "tags": ["crypto", "finance", "quantitative", "screener", "anna-app"],
    "tools": [
        {
            "name": "screener",
            "description": (
                "Run a crypto market screen on live data. `action` is one of: momentum | volatility | "
                "liquidity | breadth | quote | funding | risk_parity | neutral_alpha | pairs_arbitrage | "
                "pairs_scan | l2_depth | history | correlation | risk."
            ),
            "parameters": [
                {"name": "action", "type": "string", "required": True,
                 "description": "momentum, volatility, liquidity, breadth, quote, funding, risk_parity, neutral_alpha, pairs_arbitrage, pairs_scan, l2_depth, history, correlation or risk."},
                {"name": "top_n", "type": "integer", "required": False, "default": 50,
                 "description": "Momentum: number of assets to return (1-100)."},
                {"name": "min_volume_usd", "type": "number", "required": False, "default": 50000000,
                 "description": "Momentum: minimum 24h USD volume."},
                {"name": "symbol", "type": "string", "required": False, "default": "BTC",
                 "description": "Ticker for quote, risk, l2_depth, volatility or liquidity (e.g. BTC, ETH, SOL)."},
                {"name": "pair", "type": "string", "required": False, "default": "SOL/ETH",
                 "description": "Two tickers for pairs_arbitrage, e.g. SOL/ETH."},
                {"name": "symbols", "type": "string", "required": False, "default": "BTC,ETH",
                 "description": "Comma-separated tickers for history (up to 8) or correlation (up to 10; default: the 10 largest)."},
                {"name": "days", "type": "integer", "required": False, "default": 90,
                 "description": "Lookback in days: history 7-365 (default 90); correlation 20-180 and risk 20-365 (default 60)."},
            ],
        }
    ],
    "runtime": {"type": "uv", "min_version": "0.1.0"},
}

DATA = MarketData()

VOL_LOOKBACK_DAYS = 14
BETA_LOOKBACK_DAYS = 60
PAIRS_LOOKBACK_DAYS = 120
FUNDING_HOURS_PER_YEAR = 24 * 365
CROWDED_LONGS_APY = 30.0  # annualised funding, % per year
CROWDED_SHORTS_APY = -10.0
BOOK_ORDER_SIZES_USD = (5_000, 25_000, 100_000, 500_000)


# ---------- shared helpers ----------
def _merge_sources(*sources: Dict[str, Any]) -> List[Dict[str, Any]]:
    latest: Dict[str, int] = {}
    for s in sources:
        latest[s["name"]] = max(latest.get(s["name"], 0), s["fetched_at"])
    return [{"name": k, "fetched_at": v} for k, v in latest.items()]


def _envelope(action: str, sources: List[Dict[str, Any]], **fields: Any) -> Dict[str, Any]:
    return {"action": action, "as_of": int(time.time()), "sources": sources, **fields}


def calc_parkinson_volatility(high: float, low: float) -> Optional[float]:
    """Single-day Parkinson estimate from a 24h high/low range."""
    return quant.parkinson_daily_vol([high], [low])


def calc_momentum_score(pct_24h: float, pct_7d: float, vol_24h: float, mcap: float) -> float:
    """Blend of 24h and 7d returns, scaled up for liquid, large assets."""
    vol_weight = min(max(vol_24h / 500_000_000.0, 0.1), 3.0)
    mcap_factor = math.log10(max(mcap, 1_000_000.0)) / 10.0
    return (0.6 * pct_24h + 0.4 * pct_7d) * vol_weight * mcap_factor


def _turnover(volume: float, mcap: float) -> Tuple[float, str]:
    ratio = volume / mcap if mcap > 0 else 0.0
    tier = "DEEP" if ratio >= 0.05 else ("LIQUID" if ratio >= 0.02 else "THIN")
    return ratio, tier


def _find(assets: List[Dict[str, Any]], symbol: str) -> Dict[str, Any]:
    sym = (symbol or "").strip().upper()
    match = next((a for a in assets if a["symbol"] == sym), None)
    if match is None:
        raise DataUnavailable(f"{sym or 'That symbol'} is not among the top 100 coins by market cap on CoinGecko")
    return match


def _perp_universe(limit: int) -> Tuple[List[Dict[str, Any]], Dict[str, Dict[str, Any]], List[Dict[str, Any]]]:
    """Largest coins (by market cap) that also trade as Hyperliquid perpetuals."""
    assets, s1 = DATA.markets()
    perps, s2 = DATA.perps()
    return [a for a in assets if a["symbol"] in perps][:limit], perps, [s1, s2]


def _returns_by_day(coin: str, days: int) -> Tuple[Dict[int, float], Dict[str, Any]]:
    candles, src = DATA.daily_candles(coin)
    candles = candles[-(days + 1):]
    return {b["t"]: math.log(b["c"] / a["c"]) for a, b in zip(candles, candles[1:])}, src


def _aligned(series_a: Dict[int, float], series_b: Dict[int, float]) -> Tuple[List[float], List[float]]:
    days = sorted(set(series_a) & set(series_b))
    return [series_a[d] for d in days], [series_b[d] for d in days]


# ---------- actions ----------
def action_momentum(top_n: int = 50, min_volume_usd: float = 50_000_000.0) -> Dict[str, Any]:
    top_n = max(1, min(int(top_n), 100))
    assets, src = DATA.markets()
    pool = [a for a in assets if a["volume_24h_usd"] >= float(min_volume_usd)]
    scored = []
    for a in pool:
        vol = calc_parkinson_volatility(a["high_24h_usd"], a["low_24h_usd"])
        ratio, tier = _turnover(a["volume_24h_usd"], a["market_cap_usd"])
        regime = quant.vol_regime(vol)[0] if vol is not None else "UNKNOWN"
        scored.append({
            **a,
            "momentum_score": round(calc_momentum_score(a["percent_change_24h"], a["percent_change_7d"], a["volume_24h_usd"], a["market_cap_usd"]), 2),
            "parkinson_vol": round(vol, 4) if vol is not None else None,
            "regime": regime,
            "turnover_ratio": round(ratio, 4),
            "turnover_tier": tier,
        })
    scored.sort(key=lambda x: x["momentum_score"], reverse=True)
    for i, a in enumerate(scored):
        a["rank"] = i + 1
        a["percentile"] = round((len(scored) - i) / len(scored), 4)
    return _envelope("momentum", [src], universe_count=len(assets), returned_count=min(top_n, len(scored)),
                     min_volume_usd=float(min_volume_usd), assets=scored[:top_n])


def _vol_item(asset: Dict[str, Any], perps: Dict[str, Any]) -> Tuple[Dict[str, Any], Optional[Dict[str, Any]]]:
    src, vol, method = None, None, ""
    if asset["symbol"] in perps:
        try:
            candles, src = DATA.daily_candles(asset["symbol"])
            window = candles[-VOL_LOOKBACK_DAYS:]
            vol = quant.parkinson_daily_vol([c["h"] for c in window], [c["l"] for c in window])
            method = f"Parkinson, last {len(window)} daily candles (Hyperliquid)"
        except DataUnavailable:
            method = "Parkinson, 24h range only (daily history unavailable right now)"
    else:
        method = "Parkinson, 24h range only (not listed on Hyperliquid)"
    if vol is None:
        vol = calc_parkinson_volatility(asset["high_24h_usd"], asset["low_24h_usd"])
    regime, risk = quant.vol_regime(vol) if vol is not None else ("UNKNOWN", "UNKNOWN")
    item = {
        "symbol": asset["symbol"], "name": asset["name"], "price_usd": asset["price_usd"],
        "high_24h_usd": asset["high_24h_usd"], "low_24h_usd": asset["low_24h_usd"],
        "parkinson_vol": round(vol, 4) if vol is not None else None,
        "parkinson_volatility": round(vol, 4) if vol is not None else None,
        "annualized_vol": round(vol * math.sqrt(365.0), 4) if vol is not None else None,
        "regime": regime, "risk_level": risk, "method": method,
    }
    return item, src


def action_volatility(symbol: str = "ALL") -> Dict[str, Any]:
    assets, s1 = DATA.markets()
    perps, s2 = DATA.perps()
    sym = (symbol or "ALL").strip().upper()
    targets = assets[:12] if sym in ("", "ALL") else [_find(assets, sym)]
    DATA.prefetch_candles([a["symbol"] for a in targets if a["symbol"] in perps])
    items, sources = [], [s1, s2]
    for a in targets:
        item, src = _vol_item(a, perps)
        items.append(item)
        if src:
            sources.append(src)
    out = _envelope("volatility", _merge_sources(*sources), assets=items, count=len(items), lookback_days=VOL_LOOKBACK_DAYS)
    if sym not in ("", "ALL"):
        out.update(items[0])
    return out


def action_liquidity(symbol: str = "ALL") -> Dict[str, Any]:
    assets, src = DATA.markets()
    sym = (symbol or "ALL").strip().upper()
    targets = assets[:12] if sym in ("", "ALL") else [_find(assets, sym)]
    items = []
    for a in targets:
        ratio, tier = _turnover(a["volume_24h_usd"], a["market_cap_usd"])
        items.append({
            "symbol": a["symbol"], "name": a["name"], "price_usd": a["price_usd"],
            "volume_24h_usd": a["volume_24h_usd"], "market_cap_usd": a["market_cap_usd"],
            "turnover_ratio": round(ratio, 4), "turnover_tier": tier, "liquidity_grade": tier,
        })
    out = _envelope("liquidity", [src], assets=items, count=len(items))
    if sym not in ("", "ALL"):
        out.update(items[0])
    return out


def action_breadth() -> Dict[str, Any]:
    metrics, s1 = DATA.global_metrics()
    assets, s2 = DATA.markets()
    adv = sum(1 for a in assets if a["percent_change_24h"] > 0)
    dec = sum(1 for a in assets if a["percent_change_24h"] < 0)
    ratio = round(adv / max(dec, 1), 2)
    sentiment = "BROADLY_UP" if ratio >= 1.5 else ("BROADLY_DOWN" if ratio <= 0.67 else "MIXED")
    return _envelope("breadth", _merge_sources(s1, s2), **metrics, advances_count=adv, declines_count=dec,
                     universe_count=len(assets), advance_decline_ratio=ratio, market_sentiment=sentiment)


def action_quote(symbol: str = "BTC") -> Dict[str, Any]:
    assets, s1 = DATA.markets()
    perps, s2 = DATA.perps()
    a = _find(assets, symbol)
    vol_item, s3 = _vol_item(a, perps)
    ratio, tier = _turnover(a["volume_24h_usd"], a["market_cap_usd"])
    perp = perps.get(a["symbol"])
    return _envelope("quote", _merge_sources(*[s for s in (s1, s2, s3) if s]), **a,
                     high_24h=a["high_24h_usd"], low_24h=a["low_24h_usd"],
                     momentum_score=round(calc_momentum_score(a["percent_change_24h"], a["percent_change_7d"], a["volume_24h_usd"], a["market_cap_usd"]), 2),
                     parkinson_vol=vol_item["parkinson_vol"], annualized_vol=vol_item["annualized_vol"],
                     regime=vol_item["regime"], vol_method=vol_item["method"],
                     turnover_ratio=round(ratio, 4), turnover_tier=tier,
                     perp=({"funding_rate_8h": perp["funding_1h"] * 8,
                            "annualized_apy": round(perp["funding_1h"] * FUNDING_HOURS_PER_YEAR * 100, 2),
                            "open_interest_usd": round(perp["open_interest_usd"], 2)} if perp else None))


def action_funding() -> Dict[str, Any]:
    universe, perps, sources = _perp_universe(15)
    items = []
    for a in universe:
        p = perps[a["symbol"]]
        apy = p["funding_1h"] * FUNDING_HOURS_PER_YEAR * 100
        flag = "CROWDED_LONGS" if apy >= CROWDED_LONGS_APY else ("CROWDED_SHORTS" if apy <= CROWDED_SHORTS_APY else "NEUTRAL")
        items.append({
            "symbol": a["symbol"], "name": a["name"],
            "funding_rate_1h": p["funding_1h"],
            "funding_rate_8h": p["funding_1h"] * 8,
            "funding_rate_pct": round(p["funding_1h"] * 8 * 100, 4),
            "annualized_apy": round(apy, 2),
            "open_interest_usd": round(p["open_interest_usd"], 2),
            "volume_24h_usd": round(p["volume_24h_usd"], 2),
            "premium_pct": round(p["premium"] * 100, 4),
            "squeeze_risk": flag,
        })
    return _envelope("funding", _merge_sources(*sources), venue="Hyperliquid perpetuals", assets=items,
                     thresholds={"crowded_longs_apy": CROWDED_LONGS_APY, "crowded_shorts_apy": CROWDED_SHORTS_APY})


def action_risk_parity() -> Dict[str, Any]:
    candidates, _perps, sources = _perp_universe(7)
    DATA.prefetch_candles([a["symbol"] for a in candidates])
    universe, series, skipped = [], [], []
    for a in candidates:
        if len(universe) == 5:
            break
        try:
            r, src = _returns_by_day(a["symbol"], BETA_LOOKBACK_DAYS)
        except DataUnavailable:
            skipped.append(a["symbol"])
            continue
        universe.append(a)
        series.append(r)
        sources.append(src)
    if len(universe) < 2:
        raise DataUnavailable("Not enough assets with price history for a risk-parity portfolio")
    days = sorted(set.intersection(*(set(s) for s in series)))
    returns = [[s[d] for d in days] for s in series]
    if len(days) < 20:
        raise DataUnavailable("Not enough overlapping price history for a risk-parity portfolio")
    vols = [quant.stdev(r) for r in returns]
    inv = [1.0 / max(v, 1e-6) for v in vols]
    weights = [x / sum(inv) for x in inv]
    cov = quant.covariance_matrix(returns)
    port = quant.portfolio_vol(weights, cov)
    equal = quant.portfolio_vol([1.0 / len(weights)] * len(weights), cov)
    out = [{
        "symbol": a["symbol"], "name": a["name"],
        "volatility": round(v, 4), "annualized_vol": round(v * math.sqrt(365.0), 4),
        "weight": round(w, 4), "weight_pct": round(w * 100.0, 2),
    } for a, v, w in zip(universe, vols, weights)]
    return _envelope("risk_parity", _merge_sources(*sources), weights=out, lookback_days=len(days), skipped=skipped,
                     method="Inverse-volatility weights; 1-day 95% parametric VaR from the sample covariance of daily log returns",
                     portfolio_vol_daily=round(port, 5),
                     portfolio_var_95=round(1.645 * port, 5),
                     var_95_per_10k_usd=round(1.645 * port * 10_000, 2),
                     equal_weight_var_95=round(1.645 * equal, 5))


def action_neutral_alpha() -> Dict[str, Any]:
    universe, _perps, sources = _perp_universe(12)
    btc = next((a for a in universe if a["symbol"] == "BTC"), None)
    if btc is None:
        raise DataUnavailable("BTC data is unavailable, so betas cannot be computed")
    DATA.prefetch_candles([a["symbol"] for a in universe])
    btc_r, src = _returns_by_day("BTC", BETA_LOOKBACK_DAYS)
    sources.append(src)
    items, skipped = [], []
    for a in universe:
        try:
            r, src = _returns_by_day(a["symbol"], BETA_LOOKBACK_DAYS)
        except DataUnavailable:
            skipped.append(a["symbol"])
            continue
        sources.append(src)
        y, x = _aligned(r, btc_r)
        fit = quant.ols(y, x)
        beta = 1.0 if a["symbol"] == "BTC" else (fit[1] if fit else None)
        if beta is None:
            continue
        resid = a["percent_change_24h"] - beta * btc["percent_change_24h"]
        items.append({
            "symbol": a["symbol"], "name": a["name"],
            "raw_return_24h": round(a["percent_change_24h"], 2),
            "beta_btc": round(beta, 3),
            "residual_alpha_24h": round(resid, 2),
            "correlation_btc": round(quant.correlation(y, x) or 0.0, 3),
        })
    items.sort(key=lambda i: i["residual_alpha_24h"], reverse=True)
    return _envelope("neutral_alpha", _merge_sources(*sources), assets=items, skipped=skipped, lookback_days=BETA_LOOKBACK_DAYS,
                     method="Beta from OLS of daily log returns on BTC; residual = 24h return - beta x BTC 24h return")


def _closes_by_day(coin: str, days: int) -> Tuple[Dict[int, float], Dict[str, Any]]:
    candles, src = DATA.daily_candles(coin)
    return {c["t"]: c["c"] for c in candles[-days:]}, src


def _pair_result(sym_a: str, sym_b: str) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    ca, s1 = _closes_by_day(sym_a, PAIRS_LOOKBACK_DAYS)
    cb, s2 = _closes_by_day(sym_b, PAIRS_LOOKBACK_DAYS)
    days = sorted(set(ca) & set(cb))
    eg = quant.engle_granger([ca[d] for d in days], [cb[d] for d in days])
    if eg is None:
        raise DataUnavailable(f"Not enough overlapping history to test {sym_a}/{sym_b}")
    z_now = eg["zscores"][-1]
    cointegrated = eg["significance"] in ("1%", "5%")
    if not cointegrated:
        signal = "NOT_COINTEGRATED"
    elif z_now >= 2.0:
        signal = "SHORT_SPREAD"
    elif z_now <= -2.0:
        signal = "LONG_SPREAD"
    else:
        signal = "EQUILIBRIUM"
    hl = eg["half_life"]
    result = {
        "pair": f"{sym_a}/{sym_b}", "asset_a": sym_a, "asset_b": sym_b,
        "hedge_ratio_beta": round(eg["beta"], 4),
        "spread_zscore": round(z_now, 3),
        "half_life_days": round(hl, 1) if hl is not None else None,
        "adf_tstat": round(eg["adf_tstat"], 3) if eg["adf_tstat"] is not None else None,
        "critical_values": quant.EG_CRITICAL_VALUES,
        "significance": eg["significance"],
        "is_stationary": cointegrated,
        "signal": signal,
        "lookback_days": eg["n"],
        "spread_history": [{"t": d, "z": round(z, 3), "upper": 2.0, "lower": -2.0}
                           for d, z in list(zip(days, eg["zscores"]))[-60:]],
    }
    return result, [s1, s2]


def action_pairs_arbitrage(pair: str = "SOL/ETH") -> Dict[str, Any]:
    parts = [p.strip().upper() for p in (pair or "").replace("-", "/").split("/") if p.strip()]
    if len(parts) != 2 or parts[0] == parts[1]:
        raise ValueError("pair must be two different tickers, e.g. SOL/ETH")
    perps, s0 = DATA.perps()
    missing = [p for p in parts if p not in perps]
    if missing:
        raise DataUnavailable(f"{', '.join(missing)} is not listed on Hyperliquid, so no daily history is available")
    result, srcs = _pair_result(parts[0], parts[1])
    return _envelope("pairs_arbitrage", _merge_sources(s0, *srcs),
                     method="Engle-Granger: OLS of log prices, then ADF(1) on the spread; MacKinnon (2010) critical values",
                     **result)


def action_pairs_scan() -> Dict[str, Any]:
    universe, _perps, sources = _perp_universe(8)
    DATA.prefetch_candles([u["symbol"] for u in universe])
    rows = []
    for a, b in combinations([u["symbol"] for u in universe], 2):
        try:
            r, srcs = _pair_result(a, b)
        except DataUnavailable:
            continue
        sources.extend(srcs)
        rows.append({k: r[k] for k in ("pair", "asset_a", "asset_b", "hedge_ratio_beta", "spread_zscore",
                                       "half_life_days", "adf_tstat", "significance", "signal")})
    rows.sort(key=lambda r: r["adf_tstat"] if r["adf_tstat"] is not None else 0.0)
    return _envelope("pairs_scan", _merge_sources(*sources), pairs=rows, lookback_days=PAIRS_LOOKBACK_DAYS,
                     critical_values=quant.EG_CRITICAL_VALUES)


def action_l2_depth(symbol: str = "BTC") -> Dict[str, Any]:
    sym = (symbol or "BTC").strip().upper()
    book, src = DATA.l2_book(sym)
    bids, asks = book["bids"], book["asks"]
    mid = (bids[0][0] + asks[0][0]) / 2.0
    top_bid = sum(s for _, s in bids[:10])
    top_ask = sum(s for _, s in asks[:10])
    impact = []
    for n in BOOK_ORDER_SIZES_USD:
        buy = quant.book_impact_bps(asks, mid, n)
        sell = quant.book_impact_bps(bids, mid, n)
        impact.append({"order_usd": n,
                       "buy_bps": round(buy, 2) if buy is not None else None,
                       "sell_bps": round(sell, 2) if sell is not None else None})
    return _envelope("l2_depth", [src], venue="Hyperliquid perpetual", symbol=sym, mid_price=round(mid, 8),
                     spread_bps=round((asks[0][0] - bids[0][0]) / mid * 10_000.0, 3),
                     bids=[{"price": p, "amount": s} for p, s in bids[:10]],
                     asks=[{"price": p, "amount": s} for p, s in asks[:10]],
                     total_bid_vol=round(top_bid, 6), total_ask_vol=round(top_ask, 6),
                     obi_ratio=round((top_bid - top_ask) / (top_bid + top_ask), 3) if (top_bid + top_ask) > 0 else 0.0,
                     visible_levels=min(len(bids), len(asks)), book_impact=impact)


def action_history(symbols: str = "BTC,ETH", days: int = 90) -> Dict[str, Any]:
    days = max(7, min(int(days), 365))
    wanted = [s.strip().upper() for s in str(symbols or "").split(",") if s.strip()][:8]
    if not wanted:
        raise ValueError("symbols must list at least one ticker")
    perps, s0 = DATA.perps()
    series, missing, sources = {}, [], [s0]
    DATA.prefetch_candles([s for s in wanted if s in perps])
    for sym in wanted:
        if sym not in perps:
            missing.append(sym)
            continue
        candles, src = DATA.daily_candles(sym, days)
        sources.append(src)
        series[sym] = [{"t": c["t"], "close": c["c"], "high": c["h"], "low": c["l"],
                        "volume_usd": round(c["v"] * c["c"], 2)} for c in candles]
    return _envelope("history", _merge_sources(*sources), days=days, series=series, missing=missing,
                     note="Daily candles from Hyperliquid perpetual markets; the current, unfinished day is excluded. "
                          "volume_usd is that day's perp volume in coins times the close.")


def action_correlation(symbols: str = "", days: int = BETA_LOOKBACK_DAYS) -> Dict[str, Any]:
    """Pairwise correlation of daily log returns, plus each coin's beta to BTC."""
    days = max(20, min(int(days), 180))
    assets, s1 = DATA.markets()
    perps, s2 = DATA.perps()
    names = {a["symbol"]: a["name"] for a in assets}
    wanted = [s.strip().upper() for s in str(symbols or "").split(",") if s.strip()][:10]
    if not wanted:
        wanted = [a["symbol"] for a in assets if a["symbol"] in perps][:10]
    missing = [s for s in wanted if s not in perps]
    DATA.prefetch_candles([s for s in dict.fromkeys(wanted + ["BTC"]) if s in perps])
    sources, returns, skipped = [s1, s2], {}, []
    for sym in dict.fromkeys(wanted + ["BTC"]):
        if sym not in perps:
            continue
        try:
            returns[sym], src = _returns_by_day(sym, days)
            sources.append(src)
        except DataUnavailable:
            skipped.append(sym)
    if "BTC" not in returns:
        raise DataUnavailable("BTC price history is unavailable, so betas cannot be computed")
    syms = [s for s in wanted if s in returns]
    matrix = []
    for a in syms:
        row = []
        for b in syms:
            if a == b:
                row.append(1.0)
                continue
            x, y = _aligned(returns[a], returns[b])
            r = quant.correlation(x, y)
            row.append(round(r, 3) if r is not None else None)
        matrix.append(row)
    items = []
    for sym in syms:
        y, x = _aligned(returns[sym], returns["BTC"])
        fit = quant.ols(y, x)
        beta = 1.0 if sym == "BTC" else (fit[1] if fit else None)
        items.append({"symbol": sym, "name": names.get(sym, sym), "days": len(y),
                      "beta_btc": round(beta, 3) if beta is not None else None})
    return _envelope("correlation", _merge_sources(*sources), symbols=syms, matrix=matrix, assets=items,
                     missing=missing, skipped=[s for s in skipped if s in wanted], lookback_days=days,
                     method="Pearson correlation of daily log returns on shared days; beta from OLS on BTC returns")


def action_risk(symbol: str = "BTC", days: int = BETA_LOOKBACK_DAYS) -> Dict[str, Any]:
    """Realised risk for one coin from its own daily closes."""
    days = max(20, min(int(days), 365))
    sym = (symbol or "BTC").strip().upper()
    perps, s0 = DATA.perps()
    if sym not in perps:
        raise DataUnavailable(f"{sym} has no Hyperliquid perpetual, so there is no daily history to measure risk from")
    DATA.prefetch_candles(list(dict.fromkeys([sym, "BTC"])))
    candles, src = DATA.daily_candles(sym, days + 1)
    closes = [c["c"] for c in candles]
    rets = quant.log_returns(closes)
    if len(rets) < 20:
        raise DataUnavailable(f"Only {len(rets)} days of history for {sym}; at least 20 are needed")
    sigma = quant.stdev(rets)
    peak, max_dd = closes[0], 0.0
    for c in closes:
        peak = max(peak, c)
        max_dd = max(max_dd, 1.0 - c / peak)
    beta, corr, sources = None, None, [s0, src]
    if sym == "BTC":
        beta, corr = 1.0, 1.0
    else:
        btc_r, bsrc = _returns_by_day("BTC", days)
        sources.append(bsrc)
        own = {b["t"]: math.log(b["c"] / a["c"]) for a, b in zip(candles, candles[1:])}
        y, x = _aligned(own, btc_r)
        fit = quant.ols(y, x)
        beta = fit[1] if fit else None
        corr = quant.correlation(y, x)
    return _envelope("risk", _merge_sources(*sources), symbol=sym, lookback_days=len(rets),
                     daily_vol=round(sigma, 5), annualized_vol=round(sigma * math.sqrt(365.0), 4),
                     var_95_1d=round(1.645 * sigma, 5), var_95_per_10k_usd=round(1.645 * sigma * 10_000, 2),
                     max_drawdown=round(max_dd, 4), period_return=round(closes[-1] / closes[0] - 1.0, 4),
                     beta_btc=round(beta, 3) if beta is not None else None,
                     correlation_btc=round(corr, 3) if corr is not None else None,
                     method="Daily log returns of Hyperliquid perp closes; VaR = 1.645 x daily stdev; beta from OLS on BTC")


ACTIONS = {
    "momentum": lambda a: action_momentum(int(a.get("top_n", 50)), float(a.get("min_volume_usd", 50_000_000.0))),
    "volatility": lambda a: action_volatility(str(a.get("symbol", "ALL"))),
    "liquidity": lambda a: action_liquidity(str(a.get("symbol", "ALL"))),
    "breadth": lambda a: action_breadth(),
    "quote": lambda a: action_quote(str(a.get("symbol", "BTC"))),
    "funding": lambda a: action_funding(),
    "risk_parity": lambda a: action_risk_parity(),
    "neutral_alpha": lambda a: action_neutral_alpha(),
    "pairs_arbitrage": lambda a: action_pairs_arbitrage(str(a.get("pair", "SOL/ETH"))),
    "pairs_scan": lambda a: action_pairs_scan(),
    "l2_depth": lambda a: action_l2_depth(str(a.get("symbol", "BTC"))),
    "history": lambda a: action_history(str(a.get("symbols", "BTC,ETH")), int(a.get("days", 90))),
    "correlation": lambda a: action_correlation(str(a.get("symbols", "")), int(a.get("days", BETA_LOOKBACK_DAYS))),
    "risk": lambda a: action_risk(str(a.get("symbol", "BTC")), int(a.get("days", BETA_LOOKBACK_DAYS))),
}


def tool_screener(**args: Any) -> Dict[str, Any]:
    act = str(args.get("action") or "momentum").strip().lower()
    fn = ACTIONS.get(act)
    if fn is None:
        raise ValueError(f"Unknown action {act!r}; expected one of: {', '.join(ACTIONS)}")
    return fn(args)


TOOL_DISPATCH = {"screener": tool_screener}


def handle_describe(_params: Dict[str, Any]) -> Dict[str, Any]:
    return MANIFEST


def handle_invoke(params: Dict[str, Any]) -> Dict[str, Any]:
    if not isinstance(params, dict):
        return {"success": False, "error": "params must be an object"}
    tool_name = params.get("tool") or params.get("name") or "screener"
    args = params.get("arguments") or params.get("args") or params.get("parameters")
    if not isinstance(args, dict):
        args = {k: v for k, v in params.items() if k not in ("tool", "name", "method", "tool_id", "timeoutMs")}
    fn = TOOL_DISPATCH.get(tool_name)
    if fn is None:
        return {"success": False, "error": f"unknown tool: {tool_name!r}"}
    try:
        return {"success": True, "data": fn(**args)}
    except DataUnavailable as exc:
        return {"success": False, "error": str(exc), "error_type": "data_unavailable"}
    except (ValueError, TypeError) as exc:
        return {"success": False, "error": str(exc), "error_type": "invalid_input"}


def handle_health(_params: Dict[str, Any]) -> Dict[str, Any]:
    return {"status": "ok", "version": VERSION, "mode": "live", "tools_available": 1,
            "sources": ["CoinGecko (api.coingecko.com)", "Hyperliquid (api.hyperliquid.xyz)"]}


METHOD_DISPATCH = {"describe": handle_describe, "invoke": handle_invoke, "health": handle_health}


def send(message: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(message, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as err:
            send({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": f"parse error: {err}"}})
            continue
        req_id = req.get("id")
        handler = METHOD_DISPATCH.get(req.get("method"))
        if handler is None:
            send({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"method not found: {req.get('method')}"}})
            continue
        try:
            send({"jsonrpc": "2.0", "id": req_id, "result": handler(req.get("params") or {})})
        except Exception as exc:  # never let one bad request kill the plugin
            send({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32000, "message": str(exc)}})


if __name__ == "__main__":
    main()
