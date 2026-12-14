"""
Pure quantitative helpers for CMC Alpha Terminal. Standard library only.

Every function works on real price data passed in by the caller. Nothing here
invents values: when there is not enough data, functions return None.
"""

from __future__ import annotations

import math
from typing import Dict, List, Optional, Sequence, Tuple

LN2 = math.log(2.0)
PARKINSON_FACTOR = 1.0 / (4.0 * LN2)

# Engle-Granger cointegration test, two variables, constant, no trend:
# asymptotic critical values from MacKinnon (2010), Table 1.
EG_CRITICAL_VALUES = {"1%": -3.8977, "5%": -3.3365, "10%": -3.0381}


def mean(xs: Sequence[float]) -> float:
    return sum(xs) / len(xs)


def stdev(xs: Sequence[float]) -> float:
    """Sample standard deviation (n - 1)."""
    if len(xs) < 2:
        return 0.0
    m = mean(xs)
    return math.sqrt(sum((x - m) ** 2 for x in xs) / (len(xs) - 1))


def log_returns(closes: Sequence[float]) -> List[float]:
    return [math.log(b / a) for a, b in zip(closes, closes[1:]) if a > 0 and b > 0]


def parkinson_daily_vol(highs: Sequence[float], lows: Sequence[float]) -> Optional[float]:
    """Parkinson (1980) daily volatility from daily highs and lows."""
    terms = [math.log(h / l) ** 2 for h, l in zip(highs, lows) if l > 0 and h >= l]
    if not terms:
        return None
    return math.sqrt(PARKINSON_FACTOR * sum(terms) / len(terms))


def vol_regime(daily_vol: float) -> Tuple[str, str]:
    """Regime label from daily volatility. Thresholds: 2.5% and 5% per day."""
    if daily_vol < 0.025:
        return "COMPRESSION", "LOW"
    if daily_vol <= 0.05:
        return "TRENDING", "MODERATE"
    return "EXPANSION", "HIGH"


def ols(y: Sequence[float], x: Sequence[float]) -> Optional[Tuple[float, float, List[float]]]:
    """y = alpha + beta * x. Returns (alpha, beta, residuals), or None if x is constant."""
    n = len(y)
    if n != len(x) or n < 3:
        return None
    mx, my = mean(x), mean(y)
    sxx = sum((a - mx) ** 2 for a in x)
    if sxx == 0:
        return None
    beta = sum((a - mx) * (b - my) for a, b in zip(x, y)) / sxx
    alpha = my - beta * mx
    return alpha, beta, [b - alpha - beta * a for a, b in zip(x, y)]


def correlation(a: Sequence[float], b: Sequence[float]) -> Optional[float]:
    n = min(len(a), len(b))
    if n < 3:
        return None
    a, b = a[-n:], b[-n:]
    ma, mb = mean(a), mean(b)
    sa = math.sqrt(sum((x - ma) ** 2 for x in a))
    sb = math.sqrt(sum((x - mb) ** 2 for x in b))
    if sa == 0 or sb == 0:
        return None
    return sum((x - ma) * (y - mb) for x, y in zip(a, b)) / (sa * sb)


def _solve(matrix: List[List[float]], vector: List[float]) -> Optional[List[float]]:
    """Gaussian elimination with partial pivoting for a small square system."""
    n = len(vector)
    m = [row[:] + [vector[i]] for i, row in enumerate(matrix)]
    for col in range(n):
        pivot = max(range(col, n), key=lambda r: abs(m[r][col]))
        if abs(m[pivot][col]) < 1e-12:
            return None
        m[col], m[pivot] = m[pivot], m[col]
        for r in range(col + 1, n):
            f = m[r][col] / m[col][col]
            for c in range(col, n + 1):
                m[r][c] -= f * m[col][c]
    out = [0.0] * n
    for r in range(n - 1, -1, -1):
        out[r] = (m[r][n] - sum(m[r][c] * out[c] for c in range(r + 1, n))) / m[r][r]
    return out


def regression_tstat(y: Sequence[float], columns: Sequence[Sequence[float]], index: int) -> Optional[float]:
    """OLS of y on the given regressor columns; t-statistic of coefficient `index`."""
    n, k = len(y), len(columns)
    if n <= k + 1:
        return None
    xtx = [[sum(columns[i][t] * columns[j][t] for t in range(n)) for j in range(k)] for i in range(k)]
    xty = [sum(columns[i][t] * y[t] for t in range(n)) for i in range(k)]
    coef = _solve(xtx, xty)
    if coef is None:
        return None
    resid = [y[t] - sum(coef[i] * columns[i][t] for i in range(k)) for t in range(n)]
    sigma2 = sum(r * r for r in resid) / (n - k)
    # Variance of coefficient `index`: sigma2 * (X'X)^-1[index][index]
    unit = [1.0 if i == index else 0.0 for i in range(k)]
    inv_col = _solve(xtx, unit)
    if inv_col is None or inv_col[index] <= 0:
        return None
    return coef[index] / math.sqrt(sigma2 * inv_col[index])


def adf_tstat(series: Sequence[float], lags: int = 1) -> Optional[float]:
    """Augmented Dickey-Fuller t-statistic: d(s)_t = c + g*s_{t-1} + sum(p_i * d(s)_{t-i})."""
    s = list(series)
    d = [s[t] - s[t - 1] for t in range(1, len(s))]
    rows = range(lags, len(d))
    y = [d[t] for t in rows]
    cols = [[1.0 for _ in rows], [s[t] for t in rows]]  # s[t] is the level before d[t]
    for i in range(1, lags + 1):
        cols.append([d[t - i] for t in rows])
    return regression_tstat(y, cols, index=1)


def half_life(spread: Sequence[float]) -> Optional[float]:
    """Ornstein-Uhlenbeck half-life in periods, from d(s)_t = a + lam*s_{t-1}."""
    lagged = list(spread[:-1])
    delta = [b - a for a, b in zip(spread, spread[1:])]
    fit = ols(delta, lagged)
    if fit is None or fit[1] >= 0:
        return None  # not mean-reverting
    return -LN2 / fit[1]


def significance(tstat: Optional[float]) -> str:
    if tstat is None:
        return "insufficient data"
    for level in ("1%", "5%", "10%"):
        if tstat < EG_CRITICAL_VALUES[level]:
            return level
    return "not significant"


def engle_granger(closes_a: Sequence[float], closes_b: Sequence[float]) -> Optional[Dict[str, object]]:
    """Engle-Granger test on log prices: log(A) = alpha + beta * log(B) + spread."""
    n = min(len(closes_a), len(closes_b))
    if n < 30:
        return None
    la = [math.log(v) for v in closes_a[-n:]]
    lb = [math.log(v) for v in closes_b[-n:]]
    fit = ols(la, lb)
    if fit is None:
        return None
    alpha, beta, spread = fit
    t = adf_tstat(spread)
    sd = stdev(spread)
    z = [(s - mean(spread)) / sd for s in spread] if sd > 0 else [0.0 for _ in spread]
    return {
        "alpha": alpha,
        "beta": beta,
        "adf_tstat": t,
        "significance": significance(t),
        "half_life": half_life(spread),
        "zscores": z,
        "n": n,
    }


def covariance_matrix(returns: Sequence[Sequence[float]]) -> List[List[float]]:
    n = min(len(r) for r in returns)
    rs = [list(r[-n:]) for r in returns]
    ms = [mean(r) for r in rs]
    k = len(rs)
    return [[sum((rs[i][t] - ms[i]) * (rs[j][t] - ms[j]) for t in range(n)) / (n - 1) for j in range(k)] for i in range(k)]


def portfolio_vol(weights: Sequence[float], cov: Sequence[Sequence[float]]) -> float:
    k = len(weights)
    var = sum(weights[i] * weights[j] * cov[i][j] for i in range(k) for j in range(k))
    return math.sqrt(max(var, 0.0))


def book_impact_bps(levels: Sequence[Tuple[float, float]], mid: float, notional_usd: float) -> Optional[float]:
    """Average fill price vs mid, in bps, for a market order walking these levels.

    `levels` are (price, size) from best outward. Returns None when the visible
    book is too thin to fill the order.
    """
    remaining = notional_usd
    cost_qty = 0.0
    for price, size in levels:
        level_notional = price * size
        take = min(remaining, level_notional)
        cost_qty += take / price
        remaining -= take
        if remaining <= 1e-9:
            avg = notional_usd / cost_qty
            return abs(avg - mid) / mid * 10_000.0
    return None
