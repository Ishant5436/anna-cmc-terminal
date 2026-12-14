"""
Live market data for CMC Alpha Terminal from two free, keyless public APIs:

- CoinGecko (api.coingecko.com): prices, market caps, volumes, 24h/7d change,
  7-day sparklines, global market cap and BTC dominance.
- Hyperliquid (api.hyperliquid.xyz): perpetual funding rates, open interest,
  order books and daily candles.

No account or API key is needed. Responses are cached briefly to stay within
the public rate limits. When a source fails, DataUnavailable is raised: the app
says so instead of showing substitute numbers.
"""

from __future__ import annotations

import json
import os
import ssl
import threading
import time
from concurrent.futures import ThreadPoolExecutor
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, List, Optional, Tuple

VERSION = "1.2.0"
COINGECKO = "https://api.coingecko.com/api/v3"
HYPERLIQUID = "https://api.hyperliquid.xyz/info"
USER_AGENT = f"cmc-alpha-terminal/{VERSION} (+https://github.com/Ishant5436/anna-cmc-terminal)"
TIMEOUT_SECONDS = 10.0
DAY_MS = 86_400_000

# Cache lifetimes (seconds).
TTL_MARKETS = 60
TTL_GLOBAL = 120
TTL_PERPS = 30
TTL_BOOK = 5
TTL_CANDLES = 3600

# Stablecoins, tokenised real-world assets and wrapped/staked duplicates are
# left out of screens: their "momentum" or "volatility" is not market signal.
EXCLUDED_SYMBOLS = {
    "usdt", "usdc", "usds", "usde", "dai", "fdusd", "pyusd", "tusd", "usdd", "usd1", "rlusd",
    "usdg", "usdtb", "susde", "susds", "gusd", "lusd", "frax", "usdp", "bfusd", "usdf", "usdx",
    "buidl", "usyc", "ousg", "xaut", "paxg", "figr_heloc", "steth", "wsteth", "weth", "wbtc",
    "cbbtc", "wbeth", "weeth", "reth", "lbtc", "solvbtc", "jitosol", "msol", "bnsol", "cbeth",
}
EXCLUDED_NAME_WORDS = ("wrapped", "staked", "bridged", "tokenized", "usd coin")


class DataUnavailable(Exception):
    """A live data source could not be reached or returned unusable data."""


Transport = Callable[[str, str, Optional[Dict[str, Any]], Optional[Dict[str, Any]]], Any]


def _tls_context() -> ssl.SSLContext:
    """Trust store for HTTPS.

    A frozen (PyInstaller) binary carries its own OpenSSL, which on macOS has no
    CA certificates to read. We bundle certifi's CA file and use it, unless the
    user points SSL_CERT_FILE at a bundle of their own (corporate proxies).
    """
    if os.environ.get("SSL_CERT_FILE"):
        return ssl.create_default_context()
    try:
        import certifi  # bundled into the release binaries
        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


_TLS = _tls_context()


def _http_transport(method: str, url: str, params: Optional[Dict[str, Any]], body: Optional[Dict[str, Any]]) -> Any:
    if params:
        url = f"{url}?{urllib.parse.urlencode(params)}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "User-Agent": USER_AGENT,
        "Accept": "application/json",
        **({"Content-Type": "application/json"} if data is not None else {}),
    })
    with urllib.request.urlopen(req, timeout=TIMEOUT_SECONDS, context=_TLS) as resp:
        return json.loads(resp.read().decode())


class MarketData:
    def __init__(self, transport: Optional[Transport] = None, clock: Callable[[], float] = time.time):
        self._transport = transport or _http_transport
        self._clock = clock
        self._cache: Dict[str, Tuple[float, Any, float]] = {}
        self._lock = threading.Lock()

    # ---------- plumbing ----------
    def _fetch(self, key: str, ttl: float, source: str, method: str, url: str,
               params: Optional[Dict[str, Any]] = None, body: Optional[Dict[str, Any]] = None) -> Tuple[Any, float]:
        now = self._clock()
        with self._lock:
            hit = self._cache.get(key)
        if hit and hit[0] > now:
            return hit[1], hit[2]
        try:
            value = self._transport(method, url, params, body)
        except urllib.error.HTTPError as e:
            raise DataUnavailable(f"{source} returned HTTP {e.code}" + (" (rate limited, try again in a minute)" if e.code == 429 else "")) from e
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise DataUnavailable(f"{source} could not be reached: {getattr(e, 'reason', e)}") from e
        except ValueError as e:
            raise DataUnavailable(f"{source} returned data that could not be read") from e
        with self._lock:
            self._cache[key] = (now + ttl, value, now)
        return value, now

    @staticmethod
    def source(name: str, fetched_at: float) -> Dict[str, Any]:
        return {"name": name, "fetched_at": int(fetched_at)}

    # ---------- CoinGecko ----------
    def markets(self) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
        raw, at = self._fetch("cg_markets", TTL_MARKETS, "CoinGecko", "GET", f"{COINGECKO}/coins/markets", {
            "vs_currency": "usd", "order": "market_cap_desc", "per_page": 100, "page": 1,
            "sparkline": "true", "price_change_percentage": "24h,7d",
        })
        if not isinstance(raw, list) or not raw:
            raise DataUnavailable("CoinGecko returned no market data")
        out = []
        for c in raw:
            sym = str(c.get("symbol") or "").lower()
            name = str(c.get("name") or "")
            if sym in EXCLUDED_SYMBOLS or any(w in name.lower() for w in EXCLUDED_NAME_WORDS):
                continue
            price = c.get("current_price")
            if not isinstance(price, (int, float)) or price <= 0:
                continue
            spark = (c.get("sparkline_in_7d") or {}).get("price") or []
            out.append({
                "symbol": sym.upper(),
                "name": name,
                "coingecko_id": c.get("id"),
                "price_usd": float(price),
                "market_cap_usd": float(c.get("market_cap") or 0.0),
                "volume_24h_usd": float(c.get("total_volume") or 0.0),
                "high_24h_usd": float(c.get("high_24h") or price),
                "low_24h_usd": float(c.get("low_24h") or price),
                "percent_change_24h": float(c.get("price_change_percentage_24h_in_currency") or 0.0),
                "percent_change_7d": float(c.get("price_change_percentage_7d_in_currency") or 0.0),
                "circulating_supply": float(c.get("circulating_supply") or 0.0),
                "sparkline": [round(float(p), 8) for p in spark[:: max(1, len(spark) // 28)]][-28:],
                "last_updated": c.get("last_updated"),
            })
        return out, self.source("CoinGecko", at)

    def global_metrics(self) -> Tuple[Dict[str, Any], Dict[str, Any]]:
        raw, at = self._fetch("cg_global", TTL_GLOBAL, "CoinGecko", "GET", f"{COINGECKO}/global")
        d = (raw or {}).get("data") or {}
        try:
            metrics = {
                "total_market_cap_usd": float(d["total_market_cap"]["usd"]),
                "total_volume_24h_usd": float(d["total_volume"]["usd"]),
                "btc_dominance_percentage": round(float(d["market_cap_percentage"]["btc"]), 2),
                "updated_at": int(d.get("updated_at") or at),
            }
        except (KeyError, TypeError, ValueError) as e:
            raise DataUnavailable("CoinGecko global data was incomplete") from e
        return metrics, self.source("CoinGecko", at)

    # ---------- Hyperliquid ----------
    def perps(self) -> Tuple[Dict[str, Dict[str, Any]], Dict[str, Any]]:
        raw, at = self._fetch("hl_meta", TTL_PERPS, "Hyperliquid", "POST", HYPERLIQUID, body={"type": "metaAndAssetCtxs"})
        try:
            universe, ctxs = raw[0]["universe"], raw[1]
        except (KeyError, IndexError, TypeError) as e:
            raise DataUnavailable("Hyperliquid market data was incomplete") from e
        out: Dict[str, Dict[str, Any]] = {}
        for meta, ctx in zip(universe, ctxs):
            if meta.get("isDelisted"):
                continue
            try:
                mark = float(ctx["markPx"])
                out[str(meta["name"]).upper()] = {
                    "funding_1h": float(ctx["funding"]),
                    "open_interest_usd": float(ctx["openInterest"]) * mark,
                    "mark_px": mark,
                    "oracle_px": float(ctx.get("oraclePx") or mark),
                    "volume_24h_usd": float(ctx.get("dayNtlVlm") or 0.0),
                    "premium": float(ctx.get("premium") or 0.0),
                }
            except (KeyError, TypeError, ValueError):
                continue
        if not out:
            raise DataUnavailable("Hyperliquid returned no perpetual markets")
        return out, self.source("Hyperliquid", at)

    def l2_book(self, coin: str) -> Tuple[Dict[str, Any], Dict[str, Any]]:
        raw, at = self._fetch(f"hl_l2_{coin}", TTL_BOOK, "Hyperliquid", "POST", HYPERLIQUID, body={"type": "l2Book", "coin": coin})
        try:
            bids, asks = raw["levels"]
            book = {
                "bids": [(float(x["px"]), float(x["sz"])) for x in bids],
                "asks": [(float(x["px"]), float(x["sz"])) for x in asks],
            }
        except (KeyError, TypeError, ValueError) as e:
            raise DataUnavailable(f"Hyperliquid order book for {coin} was incomplete") from e
        if not book["bids"] or not book["asks"]:
            raise DataUnavailable(f"Hyperliquid has no order book for {coin}")
        return book, self.source("Hyperliquid", at)

    def daily_candles(self, coin: str, days: int = 365) -> Tuple[List[Dict[str, float]], Dict[str, Any]]:
        """Completed daily candles (the still-open day is dropped), oldest first."""
        now_ms = int(self._clock() * 1000)
        raw, at = self._fetch(f"hl_candles_{coin}", TTL_CANDLES, "Hyperliquid", "POST", HYPERLIQUID, body={
            "type": "candleSnapshot",
            "req": {"coin": coin, "interval": "1d", "startTime": now_ms - 366 * DAY_MS, "endTime": now_ms},
        })
        if not isinstance(raw, list):
            raise DataUnavailable(f"Hyperliquid returned no candles for {coin}")
        out = []
        for c in raw:
            try:
                if int(c["T"]) > now_ms:
                    continue  # today's candle is still open
                out.append({"t": int(c["t"]), "o": float(c["o"]), "h": float(c["h"]), "l": float(c["l"]),
                            "c": float(c["c"]), "v": float(c.get("v") or 0.0)})
            except (KeyError, TypeError, ValueError):
                continue
        out.sort(key=lambda c: c["t"])
        if len(out) < 2:
            raise DataUnavailable(f"Not enough price history for {coin} on Hyperliquid")
        return out[-days:], self.source("Hyperliquid", at)

    def prefetch_candles(self, coins: List[str]) -> None:
        """Warm the candle cache for several coins, four requests at a time.

        Errors are ignored here; the caller hits them again, with a clear
        message, when it reads that coin's candles.
        """
        def one(coin: str) -> None:
            try:
                self.daily_candles(coin)
            except DataUnavailable:
                pass
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(one, coins))
