"""
Tests for the CMC Alpha Screener executa.

The statistics are checked against cases with known answers. The actions run
on a real snapshot of the CoinGecko and Hyperliquid APIs (tests/fixtures), so
the tests need no network. Failure handling is checked too: when a source is
down, the plugin must say so and never substitute numbers.
"""

import json
import math
import os
import random
import sys
import urllib.error

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.abspath(os.path.join(HERE, "..", "executas", "cmc-screener")))

import cmc_plugin  # noqa: E402
import quant  # noqa: E402
from market_data import MarketData  # noqa: E402

FIXTURES = os.path.join(HERE, "fixtures")
# Recording time of the snapshot: 12h into the day of the newest BTC candle,
# so that day's still-open candle is dropped, as it would be live.
RECORDED_AT = (1797206400000 + 12 * 3600 * 1000) / 1000.0


def load(name):
    with open(os.path.join(FIXTURES, name)) as f:
        return json.load(f)


class FixtureTransport:
    """Answers the executa's HTTP calls from the recorded snapshot."""

    def __init__(self, fail=None):
        self.calls = []
        self.fail = fail

    def __call__(self, method, url, params, body):
        self.calls.append((method, url, body))
        if self.fail:
            raise self.fail
        if url.endswith("/coins/markets"):
            return load("cg_markets.json")
        if url.endswith("/global"):
            return load("cg_global.json")
        kind = body["type"]
        if kind == "metaAndAssetCtxs":
            return load("hl_meta.json")
        if kind == "l2Book":
            return load(f"hl_l2_{body['coin']}.json")
        if kind == "candleSnapshot":
            path = os.path.join(FIXTURES, f"hl_candles_{body['req']['coin']}.json")
            return load(os.path.basename(path)) if os.path.exists(path) else []
        raise AssertionError(f"unexpected request {url} {body}")


def use_snapshot(transport=None):
    transport = transport or FixtureTransport()
    cmc_plugin.DATA = MarketData(transport=transport, clock=lambda: RECORDED_AT)
    return transport


def invoke(action, **args):
    return cmc_plugin.handle_invoke({"tool": "screener", "arguments": {"action": action, **args}})


def ok(action, **args):
    res = invoke(action, **args)
    assert res["success"], res
    return res["data"]


# ---------- statistics ----------
def test_parkinson_matches_formula():
    # One day with high/low ratio e^0.1: sqrt(0.01 / (4 ln 2))
    assert math.isclose(quant.parkinson_daily_vol([math.exp(0.1)], [1.0]), math.sqrt(0.01 / (4 * math.log(2))))
    assert quant.parkinson_daily_vol([], []) is None


def test_ols_recovers_exact_line():
    x = [1.0, 2.0, 3.0, 4.0, 5.0]
    alpha, beta, resid = quant.ols([3 + 2 * v for v in x], x)
    assert math.isclose(alpha, 3.0) and math.isclose(beta, 2.0)
    assert max(abs(r) for r in resid) < 1e-12
    assert quant.ols([1.0, 2.0, 3.0], [5.0, 5.0, 5.0]) is None


def test_half_life_of_known_ar1():
    rng = random.Random(7)
    phi, s = 0.9, [0.0]
    for _ in range(4000):
        s.append(phi * s[-1] + rng.gauss(0, 1))
    expected = -math.log(2) / (phi - 1)  # about 6.6 periods
    assert abs(quant.half_life(s) - expected) < 1.0


def test_engle_granger_separates_cointegrated_from_independent():
    rng = random.Random(11)
    walk = [0.0]
    for _ in range(300):
        walk.append(walk[-1] + rng.gauss(0, 0.02))
    b = [math.exp(4 + w) for w in walk]
    noise, a = 0.0, []
    for w in walk:
        noise = 0.5 * noise + rng.gauss(0, 0.01)
        a.append(math.exp(2 + 1.5 * w + noise))
    coint = quant.engle_granger(a, b)
    assert coint["significance"] == "1%" and abs(coint["beta"] - 1.5) < 0.1

    other = [0.0]
    for _ in range(300):
        other.append(other[-1] + rng.gauss(0, 0.02))
    indep = quant.engle_granger([math.exp(3 + w) for w in other], b)
    assert indep["significance"] == "not significant"


def test_book_impact_walks_levels_and_refuses_thin_books():
    asks = [(100.0, 1.0), (101.0, 1.0)]  # $100 and $101 of notional
    assert quant.book_impact_bps(asks, 100.0, 50.0) == 0.0
    # $150: 1 unit at 100 + 0.495 units at 101 -> avg 100.334..., 33.4 bps
    assert math.isclose(quant.book_impact_bps(asks, 100.0, 150.0), (150 / (1 + 50 / 101) - 100) / 100 * 1e4)
    assert quant.book_impact_bps(asks, 100.0, 1_000.0) is None


# ---------- actions on the real snapshot ----------
def test_momentum_ranks_real_assets_and_drops_stablecoins():
    use_snapshot()
    d = ok("momentum", top_n=100, min_volume_usd=0)
    symbols = {a["symbol"] for a in d["assets"]}
    assert "BTC" in symbols and "ETH" in symbols
    assert not symbols & {"USDT", "USDC", "DAI", "USDE", "XAUT", "FIGR_HELOC"}
    scores = [a["momentum_score"] for a in d["assets"]]
    assert scores == sorted(scores, reverse=True)
    btc = next(a for a in d["assets"] if a["symbol"] == "BTC")
    raw = next(c for c in load("cg_markets.json") if c["symbol"] == "btc")
    assert btc["price_usd"] == raw["current_price"]
    assert len(btc["sparkline"]) >= 7
    assert d["sources"][0]["name"] == "CoinGecko"


def test_volatility_uses_14_real_daily_candles():
    use_snapshot()
    d = ok("volatility", symbol="BTC")
    candles = [c for c in load("hl_candles_BTC.json") if c["T"] <= RECORDED_AT * 1000][-14:]
    expected = quant.parkinson_daily_vol([float(c["h"]) for c in candles], [float(c["l"]) for c in candles])
    assert math.isclose(d["parkinson_vol"], round(expected, 4))
    assert "14 daily candles" in d["method"]


def test_funding_is_real_hyperliquid_rate_annualised():
    use_snapshot()
    d = ok("funding")
    btc = next(a for a in d["assets"] if a["symbol"] == "BTC")
    meta = load("hl_meta.json")
    i = [u["name"] for u in meta[0]["universe"]].index("BTC")
    rate = float(meta[1][i]["funding"])
    assert math.isclose(btc["funding_rate_1h"], rate)
    assert math.isclose(btc["annualized_apy"], round(rate * 24 * 365 * 100, 2))
    assert math.isclose(btc["open_interest_usd"], round(float(meta[1][i]["openInterest"]) * float(meta[1][i]["markPx"]), 2))


def test_risk_parity_weights_and_var():
    use_snapshot()
    d = ok("risk_parity")
    weights = [w["weight"] for w in d["weights"]]
    assert math.isclose(sum(weights), 1.0, abs_tol=1e-3)
    # Inverse volatility: the most volatile asset gets the smallest weight.
    by_vol = sorted(d["weights"], key=lambda w: w["volatility"])
    assert by_vol[0]["weight"] >= by_vol[-1]["weight"]
    assert 0 < d["portfolio_var_95"] < 0.5
    assert math.isclose(d["var_95_per_10k_usd"], round(d["portfolio_var_95"] * 10_000, 2), abs_tol=0.05)


def test_neutral_alpha_beta_of_btc_is_one():
    use_snapshot()
    d = ok("neutral_alpha")
    btc = next(a for a in d["assets"] if a["symbol"] == "BTC")
    assert btc["beta_btc"] == 1.0 and btc["residual_alpha_24h"] == 0.0
    assert all(-1 <= a["correlation_btc"] <= 1 for a in d["assets"])


def test_pairs_test_reports_statistic_not_invented_pvalue():
    use_snapshot()
    d = ok("pairs_arbitrage", pair="SOL/ETH")
    assert "p_value_adf" not in d
    assert d["critical_values"]["5%"] < d["critical_values"]["10%"] < 0
    assert d["significance"] in ("1%", "5%", "10%", "not significant")
    if d["significance"] in ("10%", "not significant"):
        assert d["signal"] == "NOT_COINTEGRATED"
    assert len(d["spread_history"]) == 60
    assert d["lookback_days"] == 120


def test_pairs_scan_sorted_by_strength():
    use_snapshot()
    d = ok("pairs_scan")
    stats = [p["adf_tstat"] for p in d["pairs"]]
    assert stats == sorted(stats) and len(stats) >= 10


def test_l2_depth_is_the_real_book():
    use_snapshot()
    d = ok("l2_depth", symbol="BTC")
    book = load("hl_l2_BTC.json")["levels"]
    assert d["bids"][0]["price"] == float(book[0][0]["px"])
    assert d["asks"][0]["price"] == float(book[1][0]["px"])
    assert d["spread_bps"] >= 0
    assert [x["order_usd"] for x in d["book_impact"]] == [5_000, 25_000, 100_000, 500_000]


def test_history_returns_real_closes_and_lists_missing():
    use_snapshot()
    d = ok("history", symbols="BTC,ETH,NOPE", days=30)
    assert set(d["series"]) == {"BTC", "ETH"} and d["missing"] == ["NOPE"]
    assert len(d["series"]["BTC"]) == 30
    raw = [c for c in load("hl_candles_BTC.json") if int(c["T"]) <= RECORDED_AT * 1000]
    last, bar = raw[-1], d["series"]["BTC"][-1]
    assert bar["t"] == last["t"] and math.isclose(bar["close"], float(last["c"]))
    assert math.isclose(bar["volume_usd"], float(last["v"]) * float(last["c"]), rel_tol=1e-6)


def test_breadth_counts_match_snapshot():
    use_snapshot()
    d = ok("breadth")
    g = load("cg_global.json")["data"]
    assert math.isclose(d["total_market_cap_usd"], g["total_market_cap"]["usd"])
    assert d["advances_count"] + d["declines_count"] <= d["universe_count"]


# ---------- honesty under failure ----------
def test_network_failure_is_reported_not_papered_over():
    use_snapshot(FixtureTransport(fail=urllib.error.URLError("no route")))
    res = invoke("momentum")
    assert res["success"] is False
    assert res["error_type"] == "data_unavailable"
    assert "CoinGecko could not be reached" in res["error"]


def test_rate_limit_message_is_specific():
    use_snapshot(FixtureTransport(fail=urllib.error.HTTPError("u", 429, "Too Many", {}, None)))
    res = invoke("funding")
    assert res["success"] is False and "rate limited" in res["error"]


def test_unknown_symbol_and_bad_input_are_explained():
    use_snapshot()
    assert "not among the top 100" in invoke("quote", symbol="NOTACOIN")["error"]
    assert invoke("pairs_arbitrage", pair="SOL")["error_type"] == "invalid_input"
    assert "Unknown action" in invoke("teleport")["error"]


def test_cache_avoids_repeat_requests():
    t = use_snapshot()
    ok("momentum")
    ok("momentum")
    assert sum(1 for c in t.calls if c[1].endswith("/coins/markets")) == 1


def test_no_sample_data_module_ships():
    plugin_dir = os.path.join(HERE, "..", "executas", "cmc-screener")
    assert not os.path.exists(os.path.join(plugin_dir, "sample_data.py"))
    source = open(os.path.join(plugin_dir, "cmc_plugin.py")).read()
    assert "SAMPLE_" not in source and "math.sin" not in source


# ---------- protocol ----------
def test_describe_and_health():
    m = cmc_plugin.handle_describe({})
    assert m["tools"][0]["name"] == "screener" and m["version"] == "1.2.0"
    h = cmc_plugin.handle_health({})
    assert h["status"] == "ok" and h["mode"] == "live"


def test_one_missing_history_skips_that_coin_instead_of_failing():
    # The snapshot has no candles for some perps (e.g. TRX): those are skipped and listed.
    use_snapshot()
    d = ok("neutral_alpha")
    assert "TRX" in d["skipped"] and all(a["symbol"] != "TRX" for a in d["assets"])
    v = ok("volatility", symbol="TRX")
    assert "24h range only" in v["method"] and v["parkinson_vol"] is not None


# ---------- correlation and per-coin risk ----------
def test_correlation_matrix_is_symmetric_with_unit_diagonal():
    use_snapshot()
    d = ok("correlation", symbols="BTC,ETH,SOL,NOPE")
    assert d["symbols"] == ["BTC", "ETH", "SOL"] and d["missing"] == ["NOPE"]
    m = d["matrix"]
    for i in range(3):
        assert m[i][i] == 1.0
        for j in range(3):
            assert m[i][j] == m[j][i] and -1.0 <= m[i][j] <= 1.0


def test_beta_is_the_same_on_every_screen():
    use_snapshot()
    neutral = {a["symbol"]: a["beta_btc"] for a in ok("neutral_alpha")["assets"]}
    corr = {a["symbol"]: a["beta_btc"] for a in ok("correlation", symbols="BTC,ETH,SOL")["assets"]}
    risk = ok("risk", symbol="ETH")
    assert corr["BTC"] == 1.0
    assert neutral["ETH"] == corr["ETH"] == risk["beta_btc"]
    assert neutral["SOL"] == corr["SOL"]


def test_risk_matches_an_independent_calculation():
    use_snapshot()
    d = ok("risk", symbol="SOL", days=60)
    raw = [c for c in load("hl_candles_SOL.json") if int(c["T"]) <= RECORDED_AT * 1000]
    closes = [float(c["c"]) for c in raw][-61:]
    rets = [math.log(b / a) for a, b in zip(closes, closes[1:])]
    mu = sum(rets) / len(rets)
    sd = math.sqrt(sum((r - mu) ** 2 for r in rets) / (len(rets) - 1))
    assert d["lookback_days"] == 60
    assert math.isclose(d["daily_vol"], sd, rel_tol=1e-3)
    assert math.isclose(d["var_95_per_10k_usd"], 1.645 * sd * 10_000, rel_tol=1e-3)
    peak, dd = closes[0], 0.0
    for c in closes:
        peak = max(peak, c)
        dd = max(dd, 1 - c / peak)
    assert math.isclose(d["max_drawdown"], dd, abs_tol=1e-4)


def test_risk_for_a_coin_without_perp_says_why():
    use_snapshot()
    res = invoke("risk", symbol="NOPE")
    assert res["success"] is False and "no Hyperliquid perpetual" in res["error"]
