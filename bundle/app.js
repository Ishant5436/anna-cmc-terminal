/**
 * CMC Alpha Terminal (v1.2.0)
 *
 * Every number on screen comes from the cmc-screener Executa. It reads public
 * market data (CoinGecko and Hyperliquid, no API key) and computes the
 * statistics on the user's machine. Nothing in this file is simulated: when
 * data can't be loaded, the screen says so and offers a retry.
 *
 * The AI tab is optional. It only runs when the user asks, and every other
 * screen works without it.
 */

const APP_VERSION = "1.2.0";
const EXECUTA_HANDLE = "cmc-screener";
const DEV_FALLBACK_TOOL_ID = "tool-dev-cmc-screener-12345678";
const RUNTIME_CONNECT_TIMEOUT_MS = 8000;
const HISTORY_CACHE_MS = 10 * 60 * 1000;

function getToolId() {
  return (typeof window !== "undefined"
    && window.__ANNA_TOOL_IDS__
    && window.__ANNA_TOOL_IDS__[EXECUTA_HANDLE])
  || DEV_FALLBACK_TOOL_ID;
}

function assertInvariant(condition, message) {
  if (!condition) {
    console.error("Invariant Violation: " + message);
    throw new Error("Invariant Violation: " + message);
  }
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const DEFAULT_WEIGHTS = Object.freeze({ w24: 0.30, w7d: 0.50, wVol: 0.20 });

let anna = null;
let rawAssets = [];          // momentum universe exactly as the Executa returned it
let currentAssets = [];      // coins passing the filters, scored on screen
let filteredAssets = [];     // currentAssets after the search box
let selectedAsset = null;
let sortCol = "rank";
let sortDir = "asc";
let quantWeights = { ...DEFAULT_WEIGHTS };
let currentDensity = "comfortable";
let momentumMeta = null;
let momentumError = null;
let betaBySymbol = null;     // 60-day OLS beta to BTC, from neutral_alpha
let lastBreadth = null;
let lastFunding = null;
let lastRiskParity = null;
let lastPair = null;
let lastInspected = null;
let inspectorDepth = null;  // last l2_depth result, reused when the order size changes
let aiHasOutput = false;
const loadedTabs = new Set();
const historyCache = new Map();

// mode: "connecting" | "live" | "standalone" | "error"
let rpcTelemetry = { mode: "connecting", lastLatencyMs: null, lastSuccessAt: null, lastError: null };

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function escapeHtml(v) {
  return String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function errorText(err) {
  if (!err) return "Unknown error";
  if (typeof err === "string") return err;
  return err.message || String(err);
}

function fmtNum(v, digits = 2) {
  return isNum(v) ? v.toFixed(digits) : "—";
}

function fmtPct(v, digits = 2, signed = true) {
  if (!isNum(v)) return "—";
  return `${signed && v >= 0 ? "+" : ""}${v.toFixed(digits)}%`;
}

function fmtAmount(v) {
  return isNum(v) ? v.toLocaleString("en-US", { maximumFractionDigits: 4 }) : "—";
}

// Format currency with dynamic precision based on magnitude
function formatCurrency(val) {
  if (!isNum(val)) return "—";
  const n = val;
  const a = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (a >= 1e12) return `${sign}$${(a / 1e12).toFixed(2)}T`;
  if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(2)}M`;
  if (a >= 1000) return `${sign}$${a.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (a >= 1) return `${sign}$${a.toFixed(2)}`;
  if (a === 0) return "$0.00";
  return `${sign}$${a.toPrecision(4)}`;
}

function fmtUtc(epochSeconds) {
  if (!isNum(epochSeconds)) return "";
  return new Date(epochSeconds * 1000).toISOString().slice(11, 16) + " UTC";
}

function fmtDateUtc(epochMs) {
  if (!isNum(epochMs)) return "";
  return new Date(epochMs).toISOString().slice(0, 10);
}

// "CoinGecko 14:02 UTC · Hyperliquid 14:03 UTC"
function describeSources(data) {
  const list = (data && Array.isArray(data.sources)) ? data.sources : [];
  return list.map(s => `${s.name} ${fmtUtc(s.fetched_at)}`.trim()).join(" · ");
}

function setSourceNote(id, data, extra = "") {
  const el = document.getElementById(id);
  if (!el) return;
  const src = data ? describeSources(data) : "";
  el.textContent = [src ? `Source: ${src}` : "", extra].filter(Boolean).join(" · ");
}

function stateHtml(kind, text, withRetry) {
  const role = kind === "error" ? "alert" : "status";
  return `<div class="data-state data-state-${kind}" role="${role}">
      <span class="data-state-text">${escapeHtml(text)}</span>
      ${withRetry ? `<button type="button" class="action-btn-ghost data-retry">Retry</button>` : ""}
    </div>`;
}

function bindRetry(root, retry) {
  if (!retry) return;
  root.querySelectorAll(".data-retry").forEach(btn => btn.addEventListener("click", () => retry()));
}

// Loading, error or empty message in place of a panel's content.
function showPanelState(container, kind, text, retry) {
  if (!container) return;
  container.innerHTML = stateHtml(kind, text, Boolean(retry));
  bindRetry(container, retry);
}

// Same, inside a table body.
function showRowState(tbody, colspan, kind, text, retry) {
  if (!tbody) return;
  tbody.innerHTML = `<tr class="state-row"><td colspan="${colspan}">${stateHtml(kind, text, Boolean(retry))}</td></tr>`;
  bindRetry(tbody, retry);
}

function regimeClassOf(regime) {
  const r = String(regime || "").toLowerCase();
  if (r.includes("compression")) return "compression";
  if (r.includes("trending")) return "trending";
  if (r.includes("expansion")) return "expansion";
  return "unknown";
}

// ---------------------------------------------------------------------------
// Connection to the Anna host and the screener Executa
// ---------------------------------------------------------------------------
function updateConnectionTelemetry() {
  const { mode, lastLatencyMs, lastSuccessAt, lastError } = rpcTelemetry;
  const hostLabel = document.getElementById("host-label");
  const diagStatus = document.getElementById("diag-status");
  const diagLatency = document.getElementById("diag-latency");
  const diagEndpoint = document.getElementById("diag-endpoint");
  const diagHeartbeat = document.getElementById("diag-heartbeat");
  const footerFeedMode = document.getElementById("footer-feed-mode");
  const footerTelemetry = document.getElementById("footer-telemetry-text");

  const latencyText = lastLatencyMs != null ? (lastLatencyMs + " ms") : "—";
  const heartbeatText = lastSuccessAt != null ? (Math.max(0, Math.round((Date.now() - lastSuccessAt) / 1000)) + "s ago") : "never";
  const endpointText = anna ? `Anna host → ${EXECUTA_HANDLE} (${getToolId()})` : "No Anna host";

  const labels = {
    connecting: { host: "Connecting…", status: "Connecting to Anna…", feed: "Feed: connecting", footer: `v${APP_VERSION} · connecting` },
    live: {
      host: "Live · " + latencyText,
      status: lastError ? `Connected. Last screen failed: ${lastError}` : `Connected (${latencyText} round trip)`,
      feed: lastError ? "Feed: last request failed (see panel)" : "Feed: live (CoinGecko, Hyperliquid)",
      footer: `v${APP_VERSION} · ${latencyText} round trip`,
    },
    standalone: {
      host: "No Anna host",
      status: "Not running inside Anna, so the screener tool can't be reached. Open this app from Anna.",
      feed: "Feed: offline (no Anna host)",
      footer: `v${APP_VERSION} · offline`,
    },
    error: {
      host: "Tool error",
      status: `The screener tool could not be reached: ${lastError || "unknown error"}`,
      feed: "Feed: tool unreachable",
      footer: `v${APP_VERSION} · tool unreachable`,
    },
  };
  const l = labels[mode] || labels.connecting;

  if (hostLabel) hostLabel.textContent = l.host;
  if (diagStatus) diagStatus.textContent = l.status;
  if (diagLatency) diagLatency.textContent = latencyText;
  if (diagEndpoint) diagEndpoint.textContent = endpointText;
  if (diagHeartbeat) diagHeartbeat.textContent = heartbeatText;
  if (footerFeedMode) footerFeedMode.textContent = l.feed;
  if (footerTelemetry) footerTelemetry.textContent = l.footer;
  const shownMode = mode === "live" && lastError ? "degraded" : mode;
  document.getElementById("host-status")?.setAttribute("data-mode", shownMode);
  document.querySelector(".footer-telemetry")?.setAttribute("data-mode", shownMode);
}

// Connect to the Anna App Runtime when running inside the host iframe.
const runtimeReady = (async function initRuntime() {
  updateConnectionTelemetry();
  try {
    const sdkModule = await import("/static/anna-apps/_sdk/latest/index.js");
    if (sdkModule && sdkModule.AnnaAppRuntime) {
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("timed out connecting to Anna")), RUNTIME_CONNECT_TIMEOUT_MS));
      anna = await Promise.race([sdkModule.AnnaAppRuntime.connect({ appId: "cmc-alpha-terminal" }), timeout]);
    }
  } catch (err) {
    console.warn("Anna runtime unavailable:", err);
    anna = null;
  }
  rpcTelemetry.mode = anna ? "connecting" : "standalone";
  updateConnectionTelemetry();
})();

class ScreenerError extends Error {
  constructor(message, fromTool = false) {
    super(message);
    this.name = "ScreenerError";
    this.fromTool = fromTool; // true: the tool answered with an error; the connection itself works
  }
}

// The host may hand back the Executa result as-is, wrapped in {data} or
// {result}, as a JSON string, or as MCP-style content. A {success:false}
// at any level is an error, never data.
function unwrapToolResult(res) {
  let cur = res;
  for (let depth = 0; depth < 6; depth++) {
    if (typeof cur === "string") {
      try { cur = JSON.parse(cur); } catch (_e) { throw new ScreenerError("The screener returned text instead of data", true); }
    }
    if (!cur || typeof cur !== "object") throw new ScreenerError("The screener returned no data", true);
    if (cur.success === false || cur.ok === false || cur.isError === true) {
      const msg = typeof cur.error === "string" ? cur.error : (cur.error && cur.error.message) || cur.message || "The screener reported an error";
      throw new ScreenerError(msg, true);
    }
    if (cur.error && typeof cur.error === "object" && cur.error.message) throw new ScreenerError(cur.error.message, true);
    if ("action" in cur && "as_of" in cur) return cur;
    if ("data" in cur && cur.data != null) { cur = cur.data; continue; }
    if ("result" in cur && cur.result != null) { cur = cur.result; continue; }
    if (Array.isArray(cur.content)) {
      const text = cur.content.find(c => c && c.type === "text");
      if (text) { cur = text.text; continue; }
    }
    return cur;
  }
  return cur;
}

async function callScreener(action, extraArgs = {}) {
  await runtimeReady;
  if (!anna || !anna.tools || typeof anna.tools.invoke !== "function") {
    rpcTelemetry.mode = "standalone";
    updateConnectionTelemetry();
    throw new ScreenerError("Not running inside Anna. Open CMC Alpha Terminal from Anna so it can reach its screener tool.");
  }
  const startedAt = performance.now();
  let data;
  try {
    const res = await anna.tools.invoke({ tool_id: getToolId(), method: "screener", args: { action, ...extraArgs } });
    data = unwrapToolResult(res);
    if (!data || typeof data !== "object") throw new ScreenerError("The screener returned no data", true);
    if (data.action && data.action !== action) throw new ScreenerError(`Expected ${action} data, got ${data.action}`, true);
  } catch (err) {
    const fromTool = err instanceof ScreenerError && err.fromTool;
    rpcTelemetry.lastError = errorText(err);
    if (fromTool) {
      rpcTelemetry.mode = "live";
      rpcTelemetry.lastLatencyMs = Math.round(performance.now() - startedAt);
      rpcTelemetry.lastSuccessAt = Date.now();
    } else {
      rpcTelemetry.mode = "error";
    }
    updateConnectionTelemetry();
    throw err instanceof ScreenerError ? err : new ScreenerError(errorText(err));
  }
  rpcTelemetry.mode = "live";
  rpcTelemetry.lastError = null;
  rpcTelemetry.lastLatencyMs = Math.round(performance.now() - startedAt);
  rpcTelemetry.lastSuccessAt = Date.now();
  updateConnectionTelemetry();
  return data;
}

// Normalize any response structure to a safe array of items
function normalizeArray(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (typeof data === "object") {
    if (Array.isArray(data.assets)) return data.assets;
    if (Array.isArray(data.items)) return data.items;
    if (Array.isArray(data.data)) return data.data;
    if (data.symbol) return [data];
  }
  return [];
}

// The optional AI. Returns the model's text, or throws.
function llmAvailable() {
  const annaObj = (typeof window !== "undefined" && window.anna) || anna;
  return Boolean(annaObj && annaObj.llm && typeof annaObj.llm.complete === "function");
}

async function callAnnaLLM(messages, maxTokens = 800) {
  const annaObj = (typeof window !== "undefined" && window.anna) || anna;
  const reply = await annaObj.llm.complete({ messages, maxTokens });
  if (typeof reply === "string") return reply;
  if (reply && reply.content && typeof reply.content.text === "string") return reply.content.text;
  if (reply && typeof reply.text === "string") return reply.text;
  return "";
}

// ---------------------------------------------------------------------------
// Market ribbon (CoinGecko global + top-100 breadth)
// ---------------------------------------------------------------------------
async function renderBreadthRibbon() {
  const ids = ["ribbon-mcap", "ribbon-vol", "ribbon-btc-dom", "ribbon-breadth"];
  try {
    const d = await callScreener("breadth");
    lastBreadth = d;
    const set = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };
    set("ribbon-mcap", escapeHtml(formatCurrency(d.total_market_cap_usd)));
    set("ribbon-vol", escapeHtml(formatCurrency(d.total_volume_24h_usd)));
    set("ribbon-btc-dom", escapeHtml(fmtPct(d.btc_dominance_percentage, 1, false)));
    const adv = d.advances_count, dec = d.declines_count;
    const sentiment = { BROADLY_UP: "Broadly up", BROADLY_DOWN: "Broadly down", MIXED: "Mixed" }[d.market_sentiment] || "—";
    const cls = d.market_sentiment === "BROADLY_UP" ? "up" : (d.market_sentiment === "BROADLY_DOWN" ? "down" : "");
    set("ribbon-breadth", `${escapeHtml(adv)} up / ${escapeHtml(dec)} down <span class="breadth-pill ${cls}">${escapeHtml(sentiment)}</span>`);
    const ribbon = document.querySelector(".market-ribbon");
    if (ribbon) ribbon.title = `Source: ${describeSources(d)}`;
  } catch (err) {
    ids.forEach(id => {
      const el = document.getElementById(id);
      if (el) { el.textContent = "—"; el.title = errorText(err); }
    });
  }
}

// ---------------------------------------------------------------------------
// Tab 1: momentum screener
// ---------------------------------------------------------------------------
// Generate lightweight SVG sparkline polyline
function createSparklineSvg(dataPoints, isUp) {
  const pts = Array.isArray(dataPoints) ? dataPoints.filter(isNum) : [];
  if (pts.length < 2) return `<span class="text-muted">—</span>`;
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const range = max - min || 1;
  const w = 54;
  const h = 18;
  const pad = 2;

  const coords = pts.map((val, idx) => {
    const x = pad + (idx / (pts.length - 1)) * (w - 2 * pad);
    const y = (h - pad) - ((val - min) / range) * (h - 2 * pad);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");

  const strokeClass = isUp ? "sparkline-up" : "sparkline-down";
  return `
    <svg class="sparkline-svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
      <polyline class="sparkline-polyline ${strokeClass}" points="${coords}" />
    </svg>
  `;
}

function isNeutralMode() {
  return document.getElementById("filter-alpha-mode")?.value === "neutral";
}

// Alpha Score: weighted z-scores across the coins passing the filters,
// scaled to 0-10 (5 = average). Rank follows the score shown on screen.
function recalculateScores(items) {
  if (!items || items.length === 0) return [];
  assertInvariant(Array.isArray(items), "items must be array");

  const neutral = isNeutralMode();
  let pool = items.filter(i => isNum(i.percent_change_24h) && isNum(i.percent_change_7d) && isNum(i.volume_24h_usd) && i.volume_24h_usd > 0);
  let rBtc = 0;
  if (neutral) {
    const btc = rawAssets.find(i => i.symbol === "BTC");
    if (!betaBySymbol || !btc || !isNum(btc.percent_change_24h)) return [];
    rBtc = btc.percent_change_24h;
    pool = pool.filter(i => isNum(betaBySymbol[i.symbol]));
  }
  if (pool.length === 0) return [];

  const returns24 = pool.map(i => neutral ? i.percent_change_24h - betaBySymbol[i.symbol] * rBtc : i.percent_change_24h);
  const returns7d = pool.map(i => i.percent_change_7d);
  const logVols = pool.map(i => Math.log(i.volume_24h_usd));

  const mean = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
  const std = (arr, m) => Math.sqrt(arr.reduce((a, b) => a + Math.pow(b - m, 2), 0) / arr.length) || 1;

  const m24 = mean(returns24), s24 = std(returns24, m24);
  const m7d = mean(returns7d), s7d = std(returns7d, m7d);
  const mVol = mean(logVols), sVol = std(logVols, mVol);

  const res = pool.map((item, idx) => {
    const z24 = (returns24[idx] - m24) / s24;
    const z7d = (returns7d[idx] - m7d) / s7d;
    const zVol = (logVols[idx] - mVol) / sVol;
    const rawComposite = quantWeights.w24 * z24 + quantWeights.w7d * z7d + quantWeights.wVol * zVol;
    const score = Math.min(Math.max((rawComposite + 2.5) * 2.0, 0.5), 9.95);
    return {
      ...item,
      momentum_score: parseFloat(score.toFixed(2)),
      residual_24h: neutral ? parseFloat(returns24[idx].toFixed(2)) : null,
      beta_btc: neutral ? betaBySymbol[item.symbol] : (betaBySymbol ? betaBySymbol[item.symbol] ?? null : null),
      z24: parseFloat(z24.toFixed(2)),
      z7d: parseFloat(z7d.toFixed(2)),
      zVol: parseFloat(zVol.toFixed(2)),
    };
  });
  [...res].sort((a, b) => b.momentum_score - a.momentum_score).forEach((a, i) => { a.rank = i + 1; });
  assertInvariant(res.length === pool.length, "output length matches input length");
  return res;
}

// Sorting comparator
function sortAssets(items, col, dir) {
  return [...items].sort((a, b) => {
    let vA = a[col];
    let vB = b[col];
    if (typeof vA === "string") {
      vA = vA.toLowerCase();
      vB = (vB || "").toLowerCase();
      return dir === "asc" ? vA.localeCompare(vB) : vB.localeCompare(vA);
    }
    vA = Number(vA ?? 0);
    vB = Number(vB ?? 0);
    return dir === "asc" ? vA - vB : vB - vA;
  });
}


// Render Master Table Rows
function renderTableRows() {
  const tbody = document.getElementById("momentum-tbody");
  if (!tbody) return;

  if (momentumError) {
    showRowState(tbody, 8, "error", `Couldn't load market data: ${momentumError}`, renderMomentumScreen);
    return;
  }
  if (rawAssets.length === 0) {
    showRowState(tbody, 8, "loading", "Loading live market data…");
    return;
  }
  if (filteredAssets.length === 0) {
    const msg = isNeutralMode() && !betaBySymbol
      ? "Beta-neutral mode needs BTC betas, which couldn't be loaded."
      : "No coins match these filters. Lower Min Volume, widen the universe, or clear the search.";
    showRowState(tbody, 8, "empty", msg);
    return;
  }

  tbody.innerHTML = filteredAssets.map(item => {
    const isUp24 = (item.percent_change_24h ?? 0) >= 0;
    const isUp7d = (item.percent_change_7d ?? 0) >= 0;
    const score = item.momentum_score;
    const scorePct = Math.min(Math.max((score / 10) * 100, 0), 100);
    const isTopDecile = score >= 7.5;
    const isSelected = selectedAsset && selectedAsset.symbol === item.symbol;
    const sym = escapeHtml(item.symbol);

    return `
      <tr class="${isSelected ? 'selected' : ''}" data-symbol="${sym}">
        <td style="font-weight: 700; color: #ffffff;">#${item.rank}</td>
        <td>
          <div class="asset-cell">
            <div class="asset-icon-box">${escapeHtml((item.symbol || "").slice(0, 3))}</div>
            <div class="asset-text-group">
              <span class="asset-symbol">${sym}</span>
              <span class="asset-name">${escapeHtml(item.name || "")}</span>
            </div>
          </div>
        </td>
        <td class="th-num font-bold">${formatCurrency(item.price_usd)}</td>
        <td class="th-num">
          <span class="pct-badge ${isUp24 ? 'up' : 'down'} font-mono">${isUp24 ? '▲ +' : '▼ '}${Math.abs(item.percent_change_24h).toFixed(2)}%</span>
        </td>
        <td class="th-num">
          <span class="pct-badge ${isUp7d ? 'up' : 'down'} font-mono">${isUp7d ? '▲ +' : '▼ '}${Math.abs(item.percent_change_7d).toFixed(2)}%</span>
        </td>
        <td class="th-num" style="color: var(--muted-foreground);">${formatCurrency(item.volume_24h_usd)}</td>
        <td style="text-align: center;">
          ${createSparklineSvg(item.sparkline, isUp7d)}
        </td>
        <td>
          <div class="alpha-cell">
            <span class="alpha-num">${score.toFixed(2)}<span class="alpha-num-scale">/10</span></span>
            <div class="alpha-progress-track">
              <div class="alpha-progress-fill ${isTopDecile ? 'top-decile' : ''}" style="width: ${scorePct}%;"></div>
            </div>
          </div>
        </td>
      </tr>
    `;
  }).join("");

  tbody.querySelectorAll("tr[data-symbol]").forEach(row => {
    row.addEventListener("click", () => selectAsset(row.getAttribute("data-symbol")));
  });
}

// Calibrated bidirectional bar calculation relative to universe mean (0 sigma)
function applyBidirectionalBar(el, zVal) {
  if (!el) return;
  const z = typeof zVal === "number" && !isNaN(zVal) ? zVal : 0;
  const clampedMag = Math.min(Math.max(Math.abs(z) / 3.0, 0.04), 1.0);
  const barWidthPct = clampedMag * 50;
  if (z >= 0) {
    el.style.left = "50%";
    el.style.width = `${barWidthPct.toFixed(1)}%`;
    el.className = "bidirectional-fill up";
  } else {
    el.style.left = `${(50 - barWidthPct).toFixed(1)}%`;
    el.style.width = `${barWidthPct.toFixed(1)}%`;
    el.className = "bidirectional-fill down";
  }
}


function updateWeightPills() {
  const pills = document.querySelectorAll(".factor-weight-pill");
  const w = [quantWeights.w24, quantWeights.w7d, quantWeights.wVol];
  pills.forEach((p, i) => { if (isNum(w[i])) p.textContent = `${Math.round(w[i] * 100)}% w`; });
  const badgeLabel = document.getElementById("weights-badge-label");
  if (badgeLabel) {
    badgeLabel.textContent = `24H ${Math.round(quantWeights.w24 * 100)}% · 7D ${Math.round(quantWeights.w7d * 100)}% · VOL ${Math.round(quantWeights.wVol * 100)}%`;
  }
}

function populateDetailPaneFactors(asset) {
  assertInvariant(asset !== null && typeof asset === "object", "asset must be valid object");
  assertInvariant(typeof asset.symbol === "string", "asset.symbol must be string");

  const setZ = (barId, valId, z) => {
    const el = document.getElementById(valId);
    if (el) el.textContent = isNum(z) ? `${z >= 0 ? '+' : ''}${z.toFixed(2)} σ` : "—";
    applyBidirectionalBar(document.getElementById(barId), isNum(z) ? z : 0);
  };
  setZ("factor-bar-24h", "factor-val-24h", asset.z24);
  setZ("factor-bar-7d", "factor-val-7d", asset.z7d);
  setZ("factor-bar-vol", "factor-val-vol", asset.zVol);
  const label24 = document.getElementById("factor-name-24h");
  if (label24) label24.textContent = isNeutralMode() ? "24H Residual vs BTC (Z)" : "24H Return Z-Score";

  const elParkinson = document.getElementById("detail-parkinson-val");
  const elRegimePill = document.getElementById("detail-regime-pill");
  const elTurnover = document.getElementById("detail-turnover-val");
  const elSlippagePill = document.getElementById("detail-slippage-pill");

  if (elParkinson) elParkinson.textContent = isNum(asset.parkinson_vol) ? `${(asset.parkinson_vol * 100).toFixed(2)}%` : "—";
  if (elRegimePill) {
    const regime = asset.regime && asset.regime !== "UNKNOWN" ? asset.regime : "—";
    elRegimePill.textContent = regime;
    elRegimePill.className = `risk-v regime-pill ${regimeClassOf(regime)}`;
  }
  if (elTurnover) elTurnover.textContent = isNum(asset.turnover_ratio) ? `${(asset.turnover_ratio * 100).toFixed(2)}%` : "—";
  if (elSlippagePill) {
    const tier = asset.turnover_tier || "—";
    elSlippagePill.textContent = tier;
    elSlippagePill.className = `risk-v tier-pill ${tier === "DEEP" ? "minimal" : ""}`;
  }
}

function selectAsset(symbol) {
  assertInvariant(typeof symbol === "string", "symbol must be string");
  const asset = currentAssets.find(a => a.symbol === symbol) || filteredAssets[0];
  if (!asset) return;
  selectedAsset = asset;

  document.querySelectorAll("#momentum-tbody tr").forEach(r => {
    r.classList.toggle("selected", r.getAttribute("data-symbol") === asset.symbol);
  });

  const setText = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
  setText("detail-symbol", asset.symbol);
  setText("detail-name", asset.name || "");
  setText("detail-rank", `Rank #${asset.rank}`);
  setText("detail-price", formatCurrency(asset.price_usd));

  const el24h = document.getElementById("detail-24h");
  if (el24h) {
    const isUp = (asset.percent_change_24h ?? 0) >= 0;
    el24h.textContent = fmtPct(asset.percent_change_24h);
    el24h.className = `detail-24h font-mono font-bold ${isUp ? 'up' : 'down'}`;
  }

  const score = asset.momentum_score;
  setText("detail-score-fraction", `${score.toFixed(2)} / 10.0`);
  const meter = document.getElementById("detail-meter-fill");
  if (meter) meter.style.width = `${Math.min(Math.max((score / 10) * 100, 0), 100)}%`;

  const elInterpretation = document.getElementById("detail-interpretation");
  if (elInterpretation) {
    const n = currentAssets.length;
    let text, cls;
    if (score >= 7.5) { text = `Well above the average of these ${n} coins`; cls = "up"; }
    else if (score >= 5.0) { text = `Above the average of these ${n} coins`; cls = "up"; }
    else { text = `Below the average of these ${n} coins`; cls = "down"; }
    elInterpretation.innerHTML = `<span class="status-dot-sm ${cls}"></span> ${escapeHtml(text)}`;
    elInterpretation.className = `meter-interpretation font-mono ${cls}`;
  }

  setText("detail-action-symbol", asset.symbol);
  setText("detail-action-rank", `#${asset.rank}`);
  populateDetailPaneFactors(asset);
}

// Filters run locally on the loaded universe; scores are relative to the coins that pass them.
function applyLocalFiltersAndSort() {
  const minVol = Number(document.getElementById("filter-min-volume")?.value || 0);
  const topN = Number(document.getElementById("filter-universe")?.value || 100);
  const search = (document.getElementById("filter-search-input")?.value || "").trim().toLowerCase();

  const byCap = [...rawAssets].sort((a, b) => (b.market_cap_usd ?? 0) - (a.market_cap_usd ?? 0)).slice(0, topN);
  const pool = byCap.filter(a => (a.volume_24h_usd ?? 0) >= minVol);
  currentAssets = recalculateScores(pool);

  filteredAssets = currentAssets.filter(item =>
    !search || item.symbol.toLowerCase().includes(search) || (item.name && item.name.toLowerCase().includes(search)));
  filteredAssets = sortAssets(filteredAssets, sortCol, sortDir);

  const countEl = document.getElementById("filter-result-count");
  if (countEl) {
    if (rawAssets.length === 0) {
      countEl.textContent = momentumError ? "No data" : "Loading…";
    } else {
      const neutralNote = isNeutralMode() ? " · beta-neutral: coins with a 60-day BTC beta only" : "";
      countEl.textContent = `Showing ${filteredAssets.length} · scored against ${currentAssets.length} coins passing filters (vol ≥ ${formatCurrency(minVol)})${neutralNote}`;
    }
  }

  renderTableRows();

  if (selectedAsset && filteredAssets.some(a => a.symbol === selectedAsset.symbol)) {
    selectAsset(selectedAsset.symbol);
  } else if (filteredAssets.length > 0) {
    selectAsset(filteredAssets[0].symbol);
  }
}

async function ensureBetas() {
  if (betaBySymbol) return true;
  try {
    const d = await callScreener("neutral_alpha");
    const map = {};
    normalizeArray(d).forEach(a => { if (isNum(a.beta_btc)) map[a.symbol] = a.beta_btc; });
    betaBySymbol = map;
    return true;
  } catch (err) {
    showTerminalToast(`Couldn't load BTC betas: ${errorText(err)}`, "error");
    return false;
  }
}

async function onAlphaModeChange() {
  const sel = document.getElementById("filter-alpha-mode");
  if (sel && sel.value === "neutral") {
    const ok = await ensureBetas();
    if (!ok) sel.value = "raw";
  }
  applyLocalFiltersAndSort();
}

async function renderMomentumScreen() {
  const spinner = document.getElementById("momentum-spinner");
  const applyBtn = document.getElementById("btn-apply-filters");
  const applyLabel = document.getElementById("apply-btn-label");
  const timeEl = document.getElementById("momentum-last-updated");

  if (spinner) spinner.classList.remove("hidden");
  if (applyLabel) applyLabel.textContent = "Loading…";
  if (applyBtn) applyBtn.disabled = true;
  if (rawAssets.length === 0) { momentumError = null; renderTableRows(); }

  try {
    const d = await callScreener("momentum", { top_n: 100, min_volume_usd: 0 });
    rawAssets = normalizeArray(d);
    momentumMeta = d;
    momentumError = null;
    if (isNeutralMode()) await ensureBetas();
  } catch (err) {
    momentumError = errorText(err);
    rawAssets = [];
  } finally {
    if (spinner) spinner.classList.add("hidden");
    if (applyLabel) applyLabel.textContent = "Refresh";
    if (applyBtn) applyBtn.disabled = false;
  }

  if (timeEl) timeEl.textContent = momentumMeta && !momentumError ? `Source: ${describeSources(momentumMeta)}` : "Source: not loaded";
  applyLocalFiltersAndSort();
}

// Setup Column Header Sorting
function initTableSorting() {
  document.querySelectorAll("th.th-sortable").forEach(th => {
    th.addEventListener("click", e => {
      // Don't sort if user clicked the methodology ⓘ icon
      if (e.target.id === "btn-explain-alpha") return;

      const col = th.getAttribute("data-sort");
      if (sortCol === col) {
        sortDir = sortDir === "asc" ? "desc" : "asc";
      } else {
        sortCol = col;
        sortDir = (col === "rank" || col === "symbol") ? "asc" : "desc";
      }

      // Update ARIA and indicators
      document.querySelectorAll("th.th-sortable").forEach(header => {
        const ind = header.querySelector(".sort-indicator");
        if (header === th) {
          header.setAttribute("aria-sort", sortDir === "asc" ? "ascending" : "descending");
          if (ind) ind.textContent = sortDir === "asc" ? "▲" : "▼";
        } else {
          header.setAttribute("aria-sort", "none");
          if (ind) ind.textContent = "↕";
        }
      });

      applyLocalFiltersAndSort();
    });
  });
}

// Density Toggle (Compact vs Comfortable)
function initDensityToggle() {
  const btn = document.getElementById("btn-toggle-density");
  const label = document.getElementById("density-label");
  if (!btn) return;

  btn.addEventListener("click", () => {
    if (currentDensity === "comfortable") {
      currentDensity = "compact";
      document.body.classList.remove("density-comfortable");
      document.body.classList.add("density-compact");
      if (label) label.textContent = "Comfortable";
    } else {
      currentDensity = "comfortable";
      document.body.classList.remove("density-compact");
      document.body.classList.add("density-comfortable");
      if (label) label.textContent = "Compact";
    }
  });
}

function bindWeightPresets(r24, r7d, rVol, updateWeightUI) {
  assertInvariant(typeof updateWeightUI === "function", "updateWeightUI must be callable");
  assertInvariant(r24 !== null && r7d !== null && rVol !== null, "range inputs must exist");
  const presets = {
    "balanced": [30, 50, 20],
    "short-term": [60, 30, 10],
    "macro-trend": [15, 70, 15],
    "liquidity-first": [20, 40, 40]
  };

  document.querySelectorAll(".preset-pill").forEach(pill => {
    pill.addEventListener("click", () => {
      document.querySelectorAll(".preset-pill").forEach(p => p.classList.remove("active"));
      pill.classList.add("active");
      const key = pill.getAttribute("data-preset");
      const [p24, p7d, pVol] = presets[key] || [30, 50, 20];
      if (r24) r24.value = p24;
      if (r7d) r7d.value = p7d;
      if (rVol) rVol.value = pVol;
      updateWeightUI();
    });
  });
}

// Interactive Quant Weights Modal
function initWeightsModal() {
  const modal = document.getElementById("weights-modal");
  const openBtn = document.getElementById("btn-open-weights");
  const closeBtn = document.getElementById("btn-close-weights-modal");
  const cancelBtn = document.getElementById("btn-cancel-weights");
  const saveBtn = document.getElementById("btn-save-weights");
  const [r24, r7d, rVol] = ["range-weight-24h", "range-weight-7d", "range-weight-vol"].map(id => document.getElementById(id));
  const [v24, v7d, vVol] = ["val-weight-24h", "val-weight-7d", "val-weight-vol"].map(id => document.getElementById(id));
  const sumVal = document.getElementById("weights-sum-val");

  if (!modal || !openBtn || !r24 || !r7d || !rVol) return;
  assertInvariant(modal instanceof HTMLElement && openBtn instanceof HTMLElement, "elements must be HTMLElement");
  assertInvariant(r24 instanceof HTMLInputElement, "r24 must be HTMLInputElement");

  const showModal = () => modal.classList.remove("hidden");
  const hideModal = () => modal.classList.add("hidden");

  openBtn.addEventListener("click", showModal);
  closeBtn?.addEventListener("click", hideModal);
  cancelBtn?.addEventListener("click", hideModal);

  const updateWeightUI = () => {
    const w1 = parseInt(r24.value);
    const w2 = parseInt(r7d.value);
    const w3 = parseInt(rVol.value);
    const sum = w1 + w2 + w3;

    if (v24) v24.textContent = `${w1}%`;
    if (v7d) v7d.textContent = `${w2}%`;
    if (vVol) vVol.textContent = `${w3}%`;

    if (sumVal) {
      sumVal.textContent = `${sum}%`;
      sumVal.className = `weights-sum-val font-bold ${sum === 100 ? 'up' : 'down'}`;
    }
    if (saveBtn) saveBtn.disabled = sum !== 100;
  };

  [r24, r7d, rVol].forEach(el => el?.addEventListener("input", updateWeightUI));
  bindWeightPresets(r24, r7d, rVol, updateWeightUI);

  saveBtn?.addEventListener("click", () => {
    const w1 = parseInt(r24.value) / 100;
    const w2 = parseInt(r7d.value) / 100;
    const w3 = parseInt(rVol.value) / 100;
    quantWeights = { w24: w1, w7d: w2, wVol: w3 };

    const badgeLabel = document.getElementById("weights-badge-label");
    if (badgeLabel) {
      badgeLabel.textContent = `24H ${parseInt(w1 * 100)}% · 7D ${parseInt(w2 * 100)}% · VOL ${parseInt(w3 * 100)}%`;
    }

    persistWorkspaceState("cmc_alpha_weights", quantWeights);
    updateWeightPills();
    applyLocalFiltersAndSort();
    hideModal();
  });
}

// Alpha Score Methodology Explainer Modal
function initMethodologyModal() {
  const modal = document.getElementById("methodology-modal");
  const trigger = document.getElementById("btn-explain-alpha");
  const closeBtn = document.getElementById("btn-close-methodology-modal");
  const okBtn = document.getElementById("btn-close-methodology-ok");

  if (!modal || !trigger) return;

  const show = () => modal.classList.remove("hidden");
  const hide = () => modal.classList.add("hidden");

  trigger.addEventListener("click", show);
  closeBtn?.addEventListener("click", hide);
  okBtn?.addEventListener("click", hide);
}


// Connection Diagnostic Popover
function initConnectionPopover() {
  const popover = document.getElementById("connection-popover");
  const statusPill = document.getElementById("host-status");
  const closeBtn = document.getElementById("btn-close-conn-popover");
  const reconnectBtn = document.getElementById("btn-reconnect-feed");

  if (!popover || !statusPill) return;

  statusPill.addEventListener("click", () => {
    popover.classList.toggle("hidden");
    updateConnectionTelemetry();
  });

  closeBtn?.addEventListener("click", () => popover.classList.add("hidden"));

  reconnectBtn?.addEventListener("click", async () => {
    const statusText = document.getElementById("diag-status");
    if (statusText) statusText.textContent = "Checking the screener tool…";
    reconnectBtn.disabled = true;
    try {
      await callScreener("breadth");
    } catch (_err) {
      // updateConnectionTelemetry shows the error text
    } finally {
      reconnectBtn.disabled = false;
      updateConnectionTelemetry();
    }
  });
}

// Export utilities (CSV, JSON, Markdown)
function initExportUtilities() {
  document.getElementById("btn-export-csv")?.addEventListener("click", () => {
    if (filteredAssets.length === 0) return alert("No data to export.");
    const headers = ["Rank", "Symbol", "Name", "Price_USD", "Percent_Change_24h", "Percent_Change_7d", "Volume_24h_USD", "Alpha_Score"];
    const rows = filteredAssets.map(a => [
      a.rank,
      a.symbol,
      `"${a.name || ""}"`,
      a.price_usd,
      a.percent_change_24h,
      a.percent_change_7d,
      a.volume_24h_usd,
      a.momentum_score
    ]);
    const csvContent = "data:text/csv;charset=utf-8," + [headers.join(","), ...rows.map(r => r.join(","))].join("\n");
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    link.setAttribute("href", encodedUri);
    link.setAttribute("download", `cmc_alpha_screen_${Date.now()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  });

  document.getElementById("btn-export-json")?.addEventListener("click", () => {
    if (filteredAssets.length === 0) return alert("No data to export.");
    const jsonStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(filteredAssets, null, 2));
    const link = document.createElement("a");
    link.setAttribute("href", jsonStr);
    link.setAttribute("download", `cmc_alpha_screen_${Date.now()}.json`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  });

  document.getElementById("btn-copy-markdown")?.addEventListener("click", () => {
    if (filteredAssets.length === 0) return alert("No data to copy.");
    let md = "| Rank | Asset | Price (USD) | 24H % | 7D % | Volume (USD) | Alpha Score |\n";
    md += "|---|---|---|---|---|---|---|\n";
    filteredAssets.forEach(a => {
      md += `| #${a.rank} | **${a.symbol}** (${a.name}) | ${formatCurrency(a.price_usd)} | ${a.percent_change_24h >= 0 ? '+' : ''}${a.percent_change_24h}% | ${a.percent_change_7d >= 0 ? '+' : ''}${a.percent_change_7d}% | ${formatCurrency(a.volume_24h_usd)} | **${a.momentum_score}/10** |\n`;
    });
    navigator.clipboard.writeText(md);
    alert("Copied institutional Markdown table to clipboard!");
  });
}


// Search & filter controls. Filtering is local; only Refresh calls the tool.
function initSearchAndFilterEvents() {
  const searchInput = document.getElementById("filter-search-input");
  const clearBtn = document.getElementById("btn-clear-search");
  const applyBtn = document.getElementById("btn-apply-filters");
  const minVolSelect = document.getElementById("filter-min-volume");
  const universeSelect = document.getElementById("filter-universe");
  const resetBtn = document.getElementById("btn-reset-filters");

  searchInput?.addEventListener("input", () => {
    if (clearBtn) clearBtn.classList.toggle("hidden", searchInput.value.trim().length === 0);
    applyLocalFiltersAndSort();
  });

  clearBtn?.addEventListener("click", () => {
    if (searchInput) searchInput.value = "";
    clearBtn.classList.add("hidden");
    applyLocalFiltersAndSort();
  });

  minVolSelect?.addEventListener("change", applyLocalFiltersAndSort);
  universeSelect?.addEventListener("change", applyLocalFiltersAndSort);

  resetBtn?.addEventListener("click", () => {
    if (searchInput) searchInput.value = "";
    if (clearBtn) clearBtn.classList.add("hidden");
    if (minVolSelect) minVolSelect.value = "100000000";
    if (universeSelect) universeSelect.value = "100";
    const mode = document.getElementById("filter-alpha-mode");
    if (mode) mode.value = "raw";
    applyLocalFiltersAndSort();
  });

  applyBtn?.addEventListener("click", renderMomentumScreen);
}

function sanitizeField(rawVal, maxLen = 32) {
  assertInvariant(typeof maxLen === "number", "maxLen must be numeric");
  if (typeof rawVal !== "string") return "";
  const cleaned = rawVal.replace(/[^a-zA-Z0-9\s._-]/g, "").slice(0, maxLen).trim();
  assertInvariant(cleaned.length <= maxLen, "cleaned length must not exceed maxLen");
  return cleaned;
}


// Floating in-app toast notification
function showTerminalToast(message, type = "success") {
  assertInvariant(typeof message === "string", "message must be string");
  let container = document.getElementById("terminal-toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "terminal-toast-container";
    container.className = "terminal-toast-container";
    document.body.appendChild(container);
  }
  const toast = document.createElement("div");
  toast.className = `terminal-toast ${type}`;
  toast.setAttribute("role", type === "error" ? "alert" : "status");
  toast.innerHTML = `<span class="toast-icon">${type === "error" ? "!" : "✓"}</span> <span class="toast-text">${escapeHtml(message)}</span>`;
  container.appendChild(toast);
  setTimeout(() => {
    toast.classList.add("toast-fade-out");
    setTimeout(() => { if (toast.parentNode) toast.parentNode.removeChild(toast); }, 350);
  }, type === "error" ? 5000 : 3000);
}

// Host Anna Chat Dispatch with SDK signature parity and resilient fallback
async function safeDispatchChatMessage(text) {
  assertInvariant(typeof text === "string", "text must be string");
  assertInvariant(text.length > 0, "text must not be empty");
  let dispatched = false;
  if (anna && anna.chat && typeof anna.chat.write_message === "function") {
    try {
      // Primary standard SDK call: write_message(text: string)
      await anna.chat.write_message(text);
      dispatched = true;
    } catch (err1) {
      try {
        // Fallback for object parameter variant: write_message({ text, message })
        await anna.chat.write_message({ text, message: text });
        dispatched = true;
      } catch (err2) {
        console.warn("Host chat write_message failed:", err1, err2);
      }
    }
  }
  try {
    if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(text).catch(err => {
        console.warn("Clipboard write skipped:", err);
      });
    }
  } catch (err) {
    console.warn("Clipboard API unavailable:", err);
  }
  return dispatched;
}


// "Ask Anna AI" on the momentum detail pane (optional)
function initAnnaChatIntegration() {
  let busy = false;
  const chatBtn = document.getElementById("btn-ask-anna-selected");
  if (!chatBtn) return;

  chatBtn.addEventListener("click", () => {
    if (!selectedAsset || busy) return;
    busy = true;
    const a = selectedAsset;
    const sym = sanitizeField(a.symbol, 12);
    const name = sanitizeField(a.name || "", 32);
    const promptText = `Explain why ${sym} (${name}) ranks #${a.rank} of ${currentAssets.length} on this screen. ` +
      `Alpha Score ${a.momentum_score.toFixed(2)}/10 (z-scores: 24h ${fmtNum(a.z24)}, 7d ${fmtNum(a.z7d)}, volume ${fmtNum(a.zVol)}; ` +
      `weights ${Math.round(quantWeights.w24 * 100)}/${Math.round(quantWeights.w7d * 100)}/${Math.round(quantWeights.wVol * 100)}). ` +
      `Price ${formatCurrency(a.price_usd)}, 24h ${fmtPct(a.percent_change_24h)}, 7d ${fmtPct(a.percent_change_7d)}, ` +
      `24h volume ${formatCurrency(a.volume_24h_usd)}, 24h-range Parkinson vol ${isNum(a.parkinson_vol) ? (a.parkinson_vol * 100).toFixed(2) + "%" : "n/a"}, ` +
      `turnover ${isNum(a.turnover_ratio) ? (a.turnover_ratio * 100).toFixed(2) + "%" : "n/a"}. What drives the score, and what are the main risks?`;
    routeToAICopilotWithPrompt(promptText, `${sym} (#${a.rank})`);
    setTimeout(() => { busy = false; }, 1000);
  });
}

// ---------------------------------------------------------------------------
// Tab 2: volatility regimes
// ---------------------------------------------------------------------------
function getAdvisoryByRegime(regimeClass) {
  if (regimeClass === "compression") return "Quiet: typical daily range under 2.5%";
  if (regimeClass === "trending") return "Normal: typical daily range 2.5–5%";
  if (regimeClass === "expansion") return "Wide: typical daily range over 5%";
  return "Not enough data";
}

function renderVolatilityRowHtml(item) {
  assertInvariant(item !== null && typeof item === "object", "item must be object");
  const sym = escapeHtml(item.symbol);
  const name = escapeHtml(item.name || "");
  const regimeClass = regimeClassOf(item.regime);
  const vol = item.parkinson_volatility ?? item.parkinson_vol;
  const volPct = isNum(vol) ? (vol * 100).toFixed(2) + "%" : "—";
  const volBarWidth = isNum(vol) ? Math.min(100, Math.max(4, (vol / 0.08) * 100)) : 0;
  const price = item.price_usd;
  const high = item.high_24h_usd;
  const low = item.low_24h_usd;
  let channel = `<span class="text-muted">—</span>`;
  if (isNum(price) && isNum(high) && isNum(low) && high > low) {
    const channelPct = Math.max(2, Math.min(98, ((price - low) / (high - low)) * 100));
    channel = `
        <div class="range-channel-wrap font-mono">
          <span class="range-extreme-val left">${formatCurrency(low)}</span>
          <div class="range-channel-track" title="Spot ${formatCurrency(price)} is ${channelPct.toFixed(0)}% of the way up the 24h range">
            <div class="range-channel-fill" style="width: ${channelPct}%;"></div>
            <div class="range-channel-thumb ${regimeClass}" style="left: ${channelPct}%;"></div>
          </div>
          <span class="range-extreme-val right">${formatCurrency(high)}</span>
        </div>`;
  }
  const rangeOnly = String(item.method || "").includes("24h range only");

  return `
    <tr>
      <td>
        <div class="asset-cell">
          <div class="asset-icon-box">${escapeHtml(String(item.symbol || "").slice(0, 3))}</div>
          <div class="asset-text-group">
            <span class="asset-symbol">${sym}</span>
            <span class="asset-name">${name}</span>
          </div>
        </div>
      </td>
      <td class="col-num">${formatCurrency(price)}</td>
      <td>${channel}</td>
      <td class="col-num">
        <div class="vol-sigma-cell font-mono" title="${escapeHtml(item.method || "")}">
          <span class="vol-sigma-val" style="color: var(--quant-blue);">${volPct}${rangeOnly ? ' <span class="text-muted">(24h)</span>' : ""}</span>
          <div class="vol-sigma-bar">
            <div class="vol-sigma-fill ${regimeClass}" style="width: ${volBarWidth}%;"></div>
          </div>
        </div>
      </td>
      <td>
        <span class="regime-pill ${regimeClass}">${escapeHtml(String(item.regime || "—").replace("_", " "))}</span>
      </td>
      <td>
        <span class="vol-advisory-text">${getAdvisoryByRegime(regimeClass)}</span>
      </td>
    </tr>
  `;
}

async function renderVolatilityRegimes() {
  const tbody = document.getElementById("volatility-tbody");
  const spinner = document.getElementById("volatility-spinner");
  if (!tbody) return;

  if (spinner) spinner.classList.remove("hidden");
  showRowState(tbody, 6, "loading", "Measuring volatility from daily candles…");
  try {
    const d = await callScreener("volatility", { symbol: "ALL" });
    const items = normalizeArray(d);
    if (items.length === 0) showRowState(tbody, 6, "empty", "The screener returned no coins.");
    else tbody.innerHTML = items.map(renderVolatilityRowHtml).join("");
    setSourceNote("volatility-source", d, `σ = Parkinson estimate over the last ${d.lookback_days || 14} daily candles`);
  } catch (err) {
    showRowState(tbody, 6, "error", `Couldn't load volatility: ${errorText(err)}`, renderVolatilityRegimes);
    setSourceNote("volatility-source", null);
  } finally {
    if (spinner) spinner.classList.add("hidden");
  }
}

// ---------------------------------------------------------------------------
// Tab 3: liquidity
// ---------------------------------------------------------------------------
const TURNOVER_MEANING = {
  DEEP: "Trades 5% or more of its market cap per day",
  LIQUID: "Trades 2–5% of its market cap per day",
  THIN: "Under 2% per day: check the order book before large orders",
};

async function renderLiquidityDepth() {
  const tbody = document.getElementById("liquidity-tbody");
  const spinner = document.getElementById("liquidity-spinner");
  if (!tbody) return;

  if (spinner) spinner.classList.remove("hidden");
  showRowState(tbody, 6, "loading", "Loading volume and market cap…");
  try {
    const d = await callScreener("liquidity", { symbol: "ALL" });
    const items = normalizeArray(d);
    if (items.length === 0) {
      showRowState(tbody, 6, "empty", "The screener returned no coins.");
    } else {
      tbody.innerHTML = items.map(item => {
        const tier = item.turnover_tier || "—";
        return `
          <tr>
            <td class="font-bold">${escapeHtml(item.symbol)}</td>
            <td class="th-num">${formatCurrency(item.market_cap_usd)}</td>
            <td class="th-num" style="color: var(--muted-foreground);">${formatCurrency(item.volume_24h_usd)}</td>
            <td class="th-num" style="color: var(--quant-blue); font-weight: 700;">${isNum(item.turnover_ratio) ? (item.turnover_ratio * 100).toFixed(2) + "%" : "—"}</td>
            <td><span class="tier-pill ${tier === "DEEP" ? "minimal" : ""}">${escapeHtml(tier)}</span></td>
            <td style="color: var(--foreground); font-size: 10px;">${escapeHtml(TURNOVER_MEANING[tier] || "")}</td>
          </tr>`;
      }).join("");
    }
    setSourceNote("liquidity-source", d, "Turnover = 24h volume / market cap");
  } catch (err) {
    showRowState(tbody, 6, "error", `Couldn't load liquidity: ${errorText(err)}`, renderLiquidityDepth);
    setSourceNote("liquidity-source", null);
  } finally {
    if (spinner) spinner.classList.add("hidden");
  }
}

// ---------------------------------------------------------------------------
// Tab 4: asset diagnostic
// ---------------------------------------------------------------------------
// Order-book impact from the live Hyperliquid book (walks the visible levels).
function renderSlippageMatrix(depthResult) {
  const container = document.getElementById("slippage-depth-matrix");
  if (!container) return;
  if (!depthResult || depthResult.status !== "fulfilled") {
    const reason = depthResult ? errorText(depthResult.reason) : "Not loaded";
    showPanelState(container, "empty", `Order-book impact unavailable: ${reason}`);
    return;
  }
  const depth = depthResult.value;
  const selectedQ = Number(document.getElementById("kyle-order-size-select")?.value || 25000);
  const rows = (depth.book_impact || []).map(r => {
    const isSelected = r.order_usd === selectedQ;
    const cell = bps => isNum(bps) ? `${bps.toFixed(2)} bps` : `<span class="text-muted" title="Larger than the ${escapeHtml(depth.visible_levels)} visible levels">beyond book</span>`;
    const cost = isNum(r.buy_bps) ? formatCurrency(r.order_usd * r.buy_bps / 10000) : "—";
    return `
      <tr ${isSelected ? 'class="row-selected"' : ""}>
        <td class="font-bold">${formatCurrency(r.order_usd)}${isSelected ? " ◀" : ""}</td>
        <td class="col-num ${isNum(r.buy_bps) && r.buy_bps > 20 ? "down" : "up"}">${cell(r.buy_bps)}</td>
        <td class="col-num ${isNum(r.sell_bps) && r.sell_bps > 20 ? "down" : "up"}">${cell(r.sell_bps)}</td>
        <td class="col-num">${cost}</td>
      </tr>`;
  }).join("");

  container.innerHTML = `
    <div class="slippage-header">
      <span class="slippage-title">Order-Book Impact · ${escapeHtml(depth.symbol)} (${escapeHtml(depth.venue || "Hyperliquid")})</span>
      <span class="slippage-formula-note font-mono">Market order walked through the live book, vs. mid</span>
    </div>
    <table class="slippage-table font-mono">
      <thead>
        <tr><th>Order Size</th><th>Buy Impact</th><th>Sell Impact</th><th>Buy Cost</th></tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

async function renderL2Microstructure(container, depthResult) {
  if (!container) return;
  if (!depthResult || depthResult.status !== "fulfilled") {
    const reason = depthResult ? errorText(depthResult.reason) : "Not loaded";
    showPanelState(container, "empty", `Order book unavailable: ${reason}`);
    return;
  }
  const depth = depthResult.value;
  const obi = isNum(depth.obi_ratio) ? depth.obi_ratio : 0;
  const bidPct = Math.round(((obi + 1.0) / 2.0) * 100);
  const askPct = 100 - bidPct;
  const row = (lvl, cls) => `<tr><td class="${cls} font-mono">${formatCurrency(lvl.price)}</td><td class="font-mono text-right">${fmtAmount(lvl.amount)}</td></tr>`;
  const bidRows = (depth.bids || []).slice(0, 5).map(b => row(b, "price-bid")).join("");
  const askRows = (depth.asks || []).slice(0, 5).map(a => row(a, "price-ask")).join("");

  container.innerHTML = `
    <div class="l2-micro-header">
      <span class="font-mono font-bold">ORDER BOOK &amp; IMBALANCE (TOP 10 LEVELS)</span>
      <span class="compliance-tag font-mono">Spread: ${fmtNum(depth.spread_bps, 2)} bps</span>
    </div>
    <div class="obi-track-box">
      <div class="obi-label-row font-mono">
        <span class="price-bid">Bids: ${bidPct}% (${fmtAmount(depth.total_bid_vol)})</span>
        <span class="font-bold">Imbalance: ${obi >= 0 ? "+" : ""}${obi.toFixed(3)}</span>
        <span class="price-ask">Asks: ${askPct}% (${fmtAmount(depth.total_ask_vol)})</span>
      </div>
      <div class="obi-bar-track">
        <div class="obi-bar-bid" style="width: ${bidPct}%;"></div>
        <div class="obi-bar-ask" style="width: ${askPct}%;"></div>
      </div>
    </div>
    <div class="l2-grid">
      <table class="l2-depth-table">
        <thead><tr><th>Bid Price</th><th class="text-right">Size (${escapeHtml(depth.symbol)})</th></tr></thead>
        <tbody>${bidRows}</tbody>
      </table>
      <table class="l2-depth-table">
        <thead><tr><th>Ask Price</th><th class="text-right">Size (${escapeHtml(depth.symbol)})</th></tr></thead>
        <tbody>${askRows}</tbody>
      </table>
    </div>`;
}

// 5-Axis Multi-Factor Radar Engine
function calcRadarAxisPoints(cx, cy, radius, numAxes) {
  assertInvariant(radius > 0, "radius must be positive");
  assertInvariant(numAxes === 5, "numAxes must be 5 for pentagon");
  const points = [];
  for (let i = 0; i < numAxes && i < 10; i++) {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / numAxes;
    points.push({
      x: cx + radius * Math.cos(angle),
      y: cy + radius * Math.sin(angle),
      angle
    });
  }
  return points;
}


function renderFactorRadar(item) {
  const container = document.getElementById("factor-radar-container");
  if (!container) return;

  const clamp = v => Math.min(1.0, Math.max(0.05, v));
  const axis = (label, raw, scale) => isNum(raw) ? { label, val: clamp(scale(raw)), ok: true } : { label: label + " n/a", val: 0.05, ok: false };
  const cx = 130, cy = 90, r = 64;
  const axes = [
    axis("24h Return", item.percent_change_24h, v => (v + 10) / 20),
    axis("7d Return", item.percent_change_7d, v => (v + 15) / 30),
    axis("Turnover", item.turnover_ratio, v => v / 0.12),
    axis("Calm (1-σ)", item.parkinson_vol, v => 1.0 - v / 0.08),
    axis("Size", item.market_cap_usd, v => (Math.log10(Math.max(v, 1e7)) - 7) / 5),
  ];

  const outerPoints = calcRadarAxisPoints(cx, cy, r, 5);
  let ringsHtml = "";
  [0.33, 0.66, 1.0].forEach(frac => {
    const ringPts = calcRadarAxisPoints(cx, cy, r * frac, 5);
    ringsHtml += `<polygon points="${ringPts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}" fill="none" stroke="rgba(255,255,255,0.08)" stroke-width="1"/>`;
  });

  let axisLinesHtml = "";
  let labelsHtml = "";
  outerPoints.forEach((p, idx) => {
    axisLinesHtml += `<line x1="${cx}" y1="${cy}" x2="${p.x.toFixed(1)}" y2="${p.y.toFixed(1)}" stroke="rgba(255,255,255,0.12)" stroke-width="1"/>`;
    const lx = cx + (r + 14) * Math.cos(p.angle);
    const ly = cy + (r + 14) * Math.sin(p.angle);
    labelsHtml += `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" fill="#8b95a5" font-size="8.5" font-family="var(--font-mono)" text-anchor="middle" dominant-baseline="middle">${escapeHtml(axes[idx].label)}</text>`;
  });

  const polyPts = axes.map((a, idx) => {
    const ar = r * a.val;
    return `${(cx + ar * Math.cos(outerPoints[idx].angle)).toFixed(1)},${(cy + ar * Math.sin(outerPoints[idx].angle)).toFixed(1)}`;
  }).join(" ");

  container.innerHTML = `
    <div class="radar-header">
      <span class="radar-title">Factor Profile</span>
      <span class="font-mono" style="font-size: 10px; color: var(--quant-blue);" title="24h: -10%..+10%, 7d: -15%..+15%, turnover: 0..12%, σ: 8%..0, size: $10M..$1T">scaled 0–1</span>
    </div>
    <div class="radar-stage">
      <svg class="radar-svg" viewBox="0 0 260 180" role="img" aria-label="Factor profile">
        ${ringsHtml}
        ${axisLinesHtml}
        <polygon points="${polyPts}" fill="rgba(59, 130, 246, 0.25)" stroke="#3b82f6" stroke-width="1.8"/>
        ${labelsHtml}
      </svg>
    </div>`;
}

// Realised risk from the coin's own daily history (risk action).
function renderRiskGrid(riskResult) {
  const container = document.getElementById("quant-risk-grid");
  if (!container) return;
  const header = (sub) => `
    <div class="risk-matrix-header">
      <span class="risk-matrix-title">Realised Risk</span>
      <span class="font-mono" style="font-size: 10px; color: var(--muted-foreground);">${escapeHtml(sub)}</span>
    </div>`;
  if (!riskResult || riskResult.status !== "fulfilled") {
    const reason = riskResult ? errorText(riskResult.reason) : "Not loaded";
    container.innerHTML = header("") + stateHtml("empty", `Risk unavailable: ${reason}`, false);
    return;
  }
  const d = riskResult.value;
  const pct = v => isNum(v) ? (v * 100).toFixed(2) + "%" : "—";
  container.innerHTML = `
    ${header(`${d.lookback_days} daily returns · Hyperliquid`)}
    <div class="quant-risk-grid font-mono">
      <div class="risk-metric-card">
        <span class="risk-metric-title">1-Day VaR 95%</span>
        <span class="risk-metric-val down">-${formatCurrency(d.var_95_per_10k_usd)}</span>
        <span class="risk-metric-sub">per $10k · 1.645 × daily σ (${pct(d.daily_vol)})</span>
      </div>
      <div class="risk-metric-card">
        <span class="risk-metric-title">Annualised Vol</span>
        <span class="risk-metric-val">${pct(d.annualized_vol)}</span>
        <span class="risk-metric-sub">daily σ × √365</span>
      </div>
      <div class="risk-metric-card">
        <span class="risk-metric-title">Max Drawdown</span>
        <span class="risk-metric-val down">${isNum(d.max_drawdown) ? "-" + pct(d.max_drawdown) : "—"}</span>
        <span class="risk-metric-sub">period return ${isNum(d.period_return) ? fmtPct(d.period_return * 100) : "—"}</span>
      </div>
      <div class="risk-metric-card">
        <span class="risk-metric-title">Beta to BTC (β)</span>
        <span class="risk-metric-val" style="color: var(--quant-blue);">${fmtNum(d.beta_btc)}</span>
        <span class="risk-metric-sub">correlation ${fmtNum(d.correlation_btc)}</span>
      </div>
    </div>`;
}

// Daily candles for one coin, cached for a few minutes.
async function loadHistory(symbol) {
  const hit = historyCache.get(symbol);
  if (hit && Date.now() - hit.at < HISTORY_CACHE_MS) return hit.value;
  const d = await callScreener("history", { symbols: symbol, days: 365 });
  const series = d.series && d.series[symbol];
  if (!Array.isArray(series) || series.length < 2) {
    throw new ScreenerError(`${symbol} has no Hyperliquid perpetual, so there is no daily history to chart`, true);
  }
  const value = { series, meta: d };
  historyCache.set(symbol, { at: Date.now(), value });
  return value;
}

function buildSvgChartPaths(series, width, height, extraVals) {
  assertInvariant(series.length > 1, "series must have at least 2 points");
  const chartH = height - 36;
  const vals = series.map(s => s.plot);
  const all = extraVals ? vals.concat(extraVals) : vals;
  const minP = Math.min(...all);
  const maxP = Math.max(...all);
  const span = Math.max(maxP - minP, 1e-12);
  const yOf = v => chartH - ((v - minP) / span) * (chartH - 24) - 12;
  const xOf = i => (i / (series.length - 1)) * width;

  const pts = series.map((s, i) => ({ x: xOf(i), y: yOf(s.plot), ...s }));
  const lineD = pts.reduce((acc, pt, i) => acc + `${i === 0 ? "M" : " L"} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`, "");
  const areaD = `${lineD} L ${width} ${chartH} L 0 ${chartH} Z`;

  const vols = series.map(s => s.volume).filter(isNum);
  const maxV = vols.length ? Math.max(...vols) : 0;
  const barW = Math.max(1, (width / series.length) - 1);
  let volBarsHtml = "";
  if (maxV > 0) {
    pts.forEach(pt => {
      if (!isNum(pt.volume)) return;
      const bh = (pt.volume / maxV) * 26;
      volBarsHtml += `<rect x="${(pt.x - barW / 2).toFixed(1)}" y="${(height - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" fill="rgba(59, 130, 246, 0.25)"/>`;
    });
  }
  return { lineD, areaD, volBarsHtml, pts, minP, maxP, yOf, xOf };
}

const TIMEFRAME_DAYS = { "7D": 7, "30D": 30, "90D": 90, "1Y": 365 };
let activeTimeframe = "90D";

async function renderInteractiveChart(symbol, tf) {
  assertInvariant(typeof symbol === "string", "symbol must be string");
  if (tf && TIMEFRAME_DAYS[tf]) activeTimeframe = tf;
  const container = document.getElementById("inspector-chart-container");
  if (!container) return;

  const headerHtml = (subtitle) => `
    <div class="chart-header">
      <div class="chart-title-group">
        <span class="chart-title">${escapeHtml(symbol)} Daily Close &amp; Volume</span>
        <span class="chart-subtitle font-mono">${subtitle}</span>
      </div>
      <div class="chart-timeframe-bar">
        ${Object.keys(TIMEFRAME_DAYS).map(t => `<button class="timeframe-btn ${t === activeTimeframe ? 'active' : ''}" data-tf="${t}">${t}</button>`).join("")}
      </div>
    </div>`;
  const bindTf = () => container.querySelectorAll(".timeframe-btn").forEach(btn => {
    btn.addEventListener("click", () => renderInteractiveChart(symbol, btn.getAttribute("data-tf")));
  });

  container.innerHTML = headerHtml("Loading…") + stateHtml("loading", "Loading daily candles…", false);
  bindTf();

  let primary;
  try {
    primary = await loadHistory(symbol);
  } catch (err) {
    container.innerHTML = headerHtml("") + stateHtml("empty", `Chart unavailable: ${errorText(err)}`, false);
    bindTf();
    return;
  }
  const days = TIMEFRAME_DAYS[activeTimeframe];
  let series = primary.series.slice(-days).map(p => ({ time: p.t, price: p.close, volume: p.volume_usd, plot: p.close }));

  const benchSymbol = document.getElementById("benchmark-overlay-select")?.value || "NONE";
  let benchVals = null;
  let benchNote = "";
  if (benchSymbol !== "NONE" && benchSymbol !== symbol) {
    try {
      const bench = await loadHistory(benchSymbol);
      const byT = new Map(bench.series.map(p => [p.t, p.close]));
      series = series.filter(p => byT.has(p.time));
      if (series.length >= 2) {
        const p0 = series[0].price, b0 = byT.get(series[0].time);
        series = series.map(p => ({ ...p, plot: (p.price / p0) * 100, bench: (byT.get(p.time) / b0) * 100 }));
        benchVals = series.map(p => p.bench);
        benchNote = ` · rebased to 100 vs ${escapeHtml(benchSymbol)} (dashed)`;
      }
    } catch (err) {
      benchNote = ` · ${escapeHtml(benchSymbol)} overlay unavailable`;
    }
  }
  if (series.length < 2) {
    container.innerHTML = headerHtml("") + stateHtml("empty", "Not enough history for this range.", false);
    bindTf();
    return;
  }

  const width = 560, height = 180;
  const { lineD, areaD, volBarsHtml, pts, yOf, xOf } = buildSvgChartPaths(series, width, height, benchVals);
  const lows = series.map(s => s.price);
  const range = `${formatCurrency(Math.min(...lows))} – ${formatCurrency(Math.max(...lows))}`;
  const overlay = benchVals
    ? `<path d="${benchVals.map((v, i) => `${i === 0 ? "M" : " L"} ${xOf(i).toFixed(1)} ${yOf(v).toFixed(1)}`).join("")}" fill="none" stroke="#f59e0b" stroke-width="1.5" stroke-dasharray="4,4" opacity="0.85"/>`
    : "";

  container.innerHTML = `
    ${headerHtml(`${range} · ${fmtDateUtc(series[0].time)} to ${fmtDateUtc(series[series.length - 1].time)}${benchNote}`)}
    <div class="chart-stage" id="chart-stage-box">
      <svg class="chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="${escapeHtml(symbol)} daily closes">
        <defs>
          <linearGradient id="chart-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#3b82f6" stop-opacity="0.35"/>
            <stop offset="100%" stop-color="#3b82f6" stop-opacity="0.0"/>
          </linearGradient>
        </defs>
        ${volBarsHtml}
        <path d="${areaD}" fill="url(#chart-grad)"/>
        <path d="${lineD}" fill="none" stroke="#3b82f6" stroke-width="2"/>
        ${overlay}
        <line id="chart-crosshair-x" x1="0" y1="0" x2="0" y2="${height}" stroke="rgba(255,255,255,0.25)" stroke-dasharray="3,3" style="display:none;"/>
        <circle id="chart-crosshair-dot" r="4" fill="#3b82f6" stroke="#ffffff" stroke-width="1.5" style="display:none;"/>
      </svg>
      <div id="chart-tooltip" class="chart-hud-tooltip" style="display:none;"></div>
    </div>`;

  bindTf();
  bindChartInteractions(width, pts);
}

function bindChartInteractions(width, pts) {
  assertInvariant(Array.isArray(pts), "pts must be array");
  const stage = document.getElementById("chart-stage-box");
  const lineX = document.getElementById("chart-crosshair-x");
  const dot = document.getElementById("chart-crosshair-dot");
  const tooltip = document.getElementById("chart-tooltip");
  if (!stage) return;

  stage.addEventListener("mousemove", (e) => {
    const rect = stage.getBoundingClientRect();
    const mouseX = Math.max(0, Math.min(width, ((e.clientX - rect.left) / rect.width) * width));
    const idx = Math.min(pts.length - 1, Math.max(0, Math.round((mouseX / width) * (pts.length - 1))));
    const pt = pts[idx];
    if (!pt) return;
    if (lineX) { lineX.setAttribute("x1", pt.x); lineX.setAttribute("x2", pt.x); lineX.style.display = "block"; }
    if (dot) { dot.setAttribute("cx", pt.x); dot.setAttribute("cy", pt.y); dot.style.display = "block"; }
    if (tooltip) {
      tooltip.style.display = "flex";
      tooltip.style.left = `${(pt.x / width) * 100}%`;
      tooltip.style.top = `${Math.max(20, pt.y)}px`;
      tooltip.innerHTML = `
        <span style="color:#8b95a5;">${fmtDateUtc(pt.time)} close</span>
        <span class="tooltip-price">${formatCurrency(pt.price)}</span>
        ${isNum(pt.volume) ? `<span style="color:#8b95a5;">Perp vol: ${formatCurrency(pt.volume)}</span>` : ""}`;
    }
  });

  stage.addEventListener("mouseleave", () => {
    if (lineX) lineX.style.display = "none";
    if (dot) dot.style.display = "none";
    if (tooltip) tooltip.style.display = "none";
  });
}

function normalizeCommandTicker(str) {
  assertInvariant(typeof str === "string", "input must be string");
  let s = str.trim().toUpperCase();
  s = s.replace(/^(INSPECT|VIEW|FIND|GO|CHECK|TICKER|ASSET)\s+/i, "");
  s = s.replace(/\s+(GO|BUY|SELL|QUOTE|INFO|STATS|CHART)$/i, "");
  s = s.replace(/[\/\-_]/g, " ");
  s = s.replace(/\s+(USDT|USD|BUSD|PERP)$/i, "");
  s = s.replace(/^\$/, "").trim();
  assertInvariant(typeof s === "string", "ticker must be string");
  return s;
}


async function renderAssetInspector() {
  const input = document.getElementById("inspector-search-input");
  const rawSymbol = (input?.value || (selectedAsset && selectedAsset.symbol) || "BTC").trim().toUpperCase();
  const symbol = normalizeCommandTicker(rawSymbol) || "BTC";
  if (input && input.value !== symbol) input.value = symbol;
  const banner = document.getElementById("inspector-hero-banner");
  if (!banner) return;

  lastInspected = symbol;
  persistWorkspaceState("cmc_alpha_inspected_asset", symbol);
  banner.innerHTML = stateHtml("loading", `Loading ${symbol}…`, false);
  ["inspector-chart-container", "slippage-depth-matrix", "l2-microstructure-container", "factor-radar-container", "quant-risk-grid"]
    .forEach(id => { const el = document.getElementById(id); if (el) el.innerHTML = ""; });

  const [quoteR, depthR, riskR] = await Promise.allSettled([
    callScreener("quote", { symbol }),
    callScreener("l2_depth", { symbol }),
    callScreener("risk", { symbol }),
  ]);
  if (lastInspected !== symbol) return; // the user moved on to another coin

  if (quoteR.status !== "fulfilled") {
    showPanelState(banner, "error", `Couldn't load ${symbol}: ${errorText(quoteR.reason)}`, renderAssetInspector);
    setSourceNote("inspector-source", null);
    return;
  }
  const item = quoteR.value;
  const sym = item.symbol || symbol;
  const chg = item.percent_change_24h;
  const isUp = (chg ?? 0) >= 0;
  const regime = item.regime && item.regime !== "UNKNOWN" ? String(item.regime).replace("_", " ") : "—";
  const perp = item.perp;
  const perpHtml = perp
    ? `<span class="hero-perp font-mono">Funding ${fmtPct(perp.annualized_apy, 2)} /yr · OI ${formatCurrency(perp.open_interest_usd)}</span>`
    : `<span class="hero-perp font-mono text-muted">No Hyperliquid perp</span>`;

  banner.innerHTML = `
    <div class="hero-identity">
      <div class="asset-icon-box" style="width: 36px; height: 36px; font-size: 13px;">${escapeHtml(sym.slice(0, 3))}</div>
      <div>
        <div style="display:flex; align-items:baseline; gap:8px; flex-wrap:wrap;">
          <span class="hero-symbol">${escapeHtml(sym)}</span>
          <span class="hero-name">${escapeHtml(item.name || "")}</span>
          <span class="regime-pill ${regimeClassOf(regime)} font-mono" title="${escapeHtml(item.vol_method || "")}">${escapeHtml(regime)} · σ ${isNum(item.parkinson_vol) ? (item.parkinson_vol * 100).toFixed(2) + "%" : "—"}</span>
        </div>
        ${perpHtml}
      </div>
    </div>
    <div class="hero-metrics">
      <div class="hero-price-block">
        <span class="hero-price">${formatCurrency(item.price_usd)}</span>
        <span class="hero-change ${isUp ? 'up' : 'down'}">${isNum(chg) ? `${isUp ? '▲ +' : '▼ '}${Math.abs(chg).toFixed(2)}%` : "—"}</span>
      </div>
    </div>`;

  const notes = [describeSources(item)];
  if (depthR.status === "fulfilled") notes.push(`book ${describeSources(depthR.value)}`);
  const srcEl = document.getElementById("inspector-source");
  if (srcEl) srcEl.textContent = `Source: ${notes.filter(Boolean).join(" · ")}`;

  renderInteractiveChart(sym);
  renderSlippageMatrix(depthR);
  renderL2Microstructure(document.getElementById("l2-microstructure-container"), depthR);
  renderFactorRadar(item);
  renderRiskGrid(riskR);
  inspectorDepth = depthR;
}

// Keyboard shortcuts
function initKeyboardEngine() {
  assertInvariant(typeof window !== "undefined", "window must be defined");
  const shortcutsModal = document.getElementById("shortcuts-modal");
  const btnCloseShortcuts = document.getElementById("btn-close-shortcuts-modal");
  const btnCloseOk = document.getElementById("btn-close-shortcuts-ok");
  const btnKeys = document.getElementById("btn-open-shortcuts");

  const toggleModal = () => shortcutsModal?.classList.toggle("hidden");
  btnKeys?.addEventListener("click", toggleModal);
  btnCloseShortcuts?.addEventListener("click", () => shortcutsModal?.classList.add("hidden"));
  btnCloseOk?.addEventListener("click", () => shortcutsModal?.classList.add("hidden"));

  window.addEventListener("keydown", (e) => {
    const activeEl = document.activeElement;
    const isTyping = activeEl && (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA");

    if (e.key === "Escape") {
      document.querySelectorAll(".modal-backdrop").forEach(m => m.classList.add("hidden"));
      if (isTyping) activeEl.blur();
      return;
    }
    if (isTyping) return;

    if (["1", "2", "3", "4", "5", "6", "7", "8"].includes(e.key)) {
      e.preventDefault();
      switchTabByIndex(parseInt(e.key) - 1);
    } else if (e.key === "j" || e.key === "ArrowDown") {
      e.preventDefault();
      navigateTableRows(1);
    } else if (e.key === "k" || e.key === "ArrowUp") {
      e.preventDefault();
      navigateTableRows(-1);
    } else if (e.key === "/") {
      e.preventDefault();
      document.getElementById("filter-search-input")?.focus();
    } else if (e.key === " " || ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey))) {
      e.preventDefault();
      document.getElementById("btn-open-cmd")?.click();
    } else if (e.key === ",") {
      e.preventDefault();
      document.getElementById("btn-open-settings")?.click();
    } else if (e.key === "r" || e.key === "R") {
      e.preventDefault();
      renderMomentumScreen();
    } else if (e.key === "?") {
      e.preventDefault();
      toggleModal();
    }
  });
  assertInvariant(shortcutsModal !== null, "shortcuts modal must be present in DOM");
}

function switchTabByIndex(idx) {
  assertInvariant(idx >= 0 && idx <= 7, "tab index must be between 0 and 7");
  const tabs = document.querySelectorAll(".nav-tab");
  assertInvariant(tabs.length >= 8, "must have at least 8 tabs");
  if (tabs[idx]) tabs[idx].click();
}

function navigateTableRows(direction) {
  assertInvariant(direction === 1 || direction === -1, "direction must be +1 or -1");
  const rows = Array.from(document.querySelectorAll("#momentum-tbody tr"));
  if (rows.length === 0) return;
  assertInvariant(rows.length > 0, "table must have rows");

  let currIdx = rows.findIndex(r => r.classList.contains("selected"));
  if (currIdx === -1) currIdx = direction > 0 ? -1 : rows.length;
  const nextIdx = Math.max(0, Math.min(rows.length - 1, currIdx + direction));
  const targetRow = rows[nextIdx];
  if (targetRow) {
    targetRow.click();
    targetRow.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
}

// Workspace Persistence Engine
function initWorkspacePersistence() {
  try {
    const savedWeights = localStorage.getItem("cmc_alpha_weights");
    const parsed = savedWeights ? JSON.parse(savedWeights) : null;
    if (parsed && isNum(parsed.w24) && isNum(parsed.w7d) && isNum(parsed.wVol) && Math.abs(parsed.w24 + parsed.w7d + parsed.wVol - 1) < 0.02) {
      quantWeights = { w24: parsed.w24, w7d: parsed.w7d, wVol: parsed.wVol };
      const badgeLabel = document.getElementById("weights-badge-label");
      if (badgeLabel) {
        badgeLabel.textContent = `24H ${parseInt(quantWeights.w24 * 100)}% · 7D ${parseInt(quantWeights.w7d * 100)}% · VOL ${parseInt(quantWeights.wVol * 100)}%`;
      }
    }
    const savedAsset = localStorage.getItem("cmc_alpha_inspected_asset");
    if (savedAsset) {
      const input = document.getElementById("inspector-search-input");
      if (input) input.value = savedAsset;
    }
    const savedTab = localStorage.getItem("cmc_alpha_active_tab");
    if (savedTab && savedTab !== "tab-momentum") {
      const tabBtn = document.querySelector(`.nav-tab[data-tab="${savedTab}"]`);
      if (tabBtn) tabBtn.click();
    }
  } catch (err) {
    console.warn("Storage restore error:", err);
  }
  assertInvariant(quantWeights !== null, "quantWeights must be defined");
}

function persistWorkspaceState(key, value) {
  assertInvariant(typeof key === "string" && key.length > 0, "key must be non-empty string");
  assertInvariant(value !== undefined, "value must be defined");
  try {
    localStorage.setItem(key, typeof value === "string" ? value : JSON.stringify(value));
  } catch (err) {
    console.warn("Storage persist error:", err);
  }
}


// ---------------------------------------------------------------------------
// Tab 5: correlation & beta
// ---------------------------------------------------------------------------
async function renderCorrelationHeatmap() {
  const container = document.getElementById("correlation-matrix-container");
  if (!container) return;
  showPanelState(container, "loading", "Computing correlations from daily returns…");
  let d;
  try {
    d = await callScreener("correlation", { days: 60 });
  } catch (err) {
    showPanelState(container, "error", `Couldn't compute correlations: ${errorText(err)}`, renderCorrelationHeatmap);
    setSourceNote("correlation-source", null);
    return;
  }
  const syms = d.symbols || [];
  if (syms.length === 0) {
    showPanelState(container, "empty", "No coins with daily history were available.");
    return;
  }
  const betas = {};
  (d.assets || []).forEach(a => { betas[a.symbol] = a.beta_btc; });

  let html = `<table class="correlation-table"><thead><tr><th class="sticky-col">Asset</th>`;
  syms.forEach(s => { html += `<th>${escapeHtml(s)}</th>`; });
  html += `<th>β to BTC</th></tr></thead><tbody>`;
  syms.forEach((a, i) => {
    html += `<tr><td class="sticky-col">${escapeHtml(a)}</td>`;
    (d.matrix[i] || []).forEach((val, j) => {
      let cls = "corr-neutral";
      if (i === j) cls = "corr-diagonal";
      else if (isNum(val) && val >= 0.70) cls = "corr-high";
      else if (isNum(val) && val <= -0.30) cls = "corr-inverse";
      const valStr = isNum(val) ? val.toFixed(2) : "—";
      html += `<td class="correlation-cell ${cls}" data-asset-a="${escapeHtml(a)}" title="${escapeHtml(a)} vs ${escapeHtml(syms[j])}: r = ${valStr}">${valStr}</td>`;
    });
    const beta = betas[a];
    html += `<td style="color:${isNum(beta) && beta >= 1.0 ? '#93c5fd' : '#cbd5e1'};font-weight:600">${fmtNum(beta)}</td></tr>`;
  });
  html += `</tbody></table>`;
  container.innerHTML = html;

  const extra = [`${d.lookback_days}-day daily log returns`];
  if ((d.missing || []).length) extra.push(`no perp: ${d.missing.join(", ")}`);
  if ((d.skipped || []).length) extra.push(`history unavailable: ${d.skipped.join(", ")}`);
  setSourceNote("correlation-source", d, extra.join(" · "));

  container.querySelectorAll(".correlation-cell").forEach(cell => {
    cell.addEventListener("click", () => {
      const inspInput = document.getElementById("inspector-search-input");
      if (inspInput) inspInput.value = cell.getAttribute("data-asset-a");
      switchTabByIndex(3);
      renderAssetInspector();
    });
  });
}

// --- Command palette ---
let commandPaletteIndex = 0;

function handleBenchmarkCommand(input) {
  assertInvariant(typeof input === "string", "input must be string");
  const clean = input.replace(/^(OVERLAY|BENCHMARK|VS|COMPARE)\s+/i, "").trim();
  assertInvariant(typeof clean === "string", "clean must be string");

  const select = document.getElementById("benchmark-overlay-select");
  if (!select) return false;

  const validOptions = ["BTC", "ETH", "SOL", "NONE"];
  if (validOptions.includes(clean)) {
    select.value = clean;
    select.dispatchEvent(new Event("change"));
    switchTabByIndex(3);
    return true;
  }
  return false;
}

function parseAndExecuteCommand(rawInput) {
  assertInvariant(typeof rawInput === "string", "rawInput must be string");
  const input = rawInput.trim().toUpperCase();
  assertInvariant(input.length >= 0, "input length must be valid");

  const modal = document.getElementById("command-palette-modal");
  if (modal) modal.classList.add("hidden");
  if (!input) return false;

  if (input === "1" || input === "MOM" || input === "MOMENTUM" || input === "TAB 1" || input === "T1") { switchTabByIndex(0); return true; }
  if (input === "2" || input === "VOL" || input === "VOLATILITY" || input === "TAB 2" || input === "T2") { switchTabByIndex(1); return true; }
  if (input === "3" || input === "LIQ" || input === "LIQUIDITY" || input === "TAB 3" || input === "T3") { switchTabByIndex(2); return true; }
  if (input === "4" || input === "DIAG" || input === "DIAGNOSTIC" || input === "INSP" || input === "INSPECTOR" || input === "TAB 4" || input === "T4") { switchTabByIndex(3); return true; }
  if (input === "5" || input === "CORR" || input === "CORRELATION" || input === "HEATMAP" || input === "MATRIX" || input === "TAB 5" || input === "T5") { switchTabByIndex(4); return true; }
  if (input === "6" || input === "CARRY" || input === "FUNDING" || input === "PARITY" || input === "RISK" || input === "TAB 6" || input === "T6") { switchTabByIndex(5); return true; }
  if (input === "7" || input === "STATARB" || input === "STAT-ARB" || input === "PAIRS" || input === "COINT" || input === "SPREAD" || input === "TAB 7" || input === "T7") { switchTabByIndex(6); return true; }
  if (input === "8" || input === "AI" || input === "COPILOT" || input === "ALPHA" || input === "AI ALPHA" || input === "TAB 8" || input === "T8") { switchTabByIndex(7); return true; }
  if (input === "OBI" || input === "DEPTH" || input === "ORDERBOOK") { switchTabByIndex(3); return true; }
  if (input === "DISPATCH PAIRS" || input === "DISPATCH PAIR") { dispatchAnnaStatArb(); return true; }
  if (input === "DISPATCH" || input === "BRIEF" || input === "EMIT") { dispatchAnnaQuantBrief(); return true; }

  if (input === "RESET") {
    quantWeights = { ...DEFAULT_WEIGHTS };
    persistWorkspaceState("cmc_alpha_weights", quantWeights);
    updateWeightPills();
    applyLocalFiltersAndSort();
    return true;
  }
  if (input === "KEYS" || input === "HOTKEYS" || input === "HELP" || input === "SHORTCUTS") {
    document.getElementById("shortcuts-modal")?.classList.remove("hidden");
    return true;
  }
  if (input === "CONFIG" || input === "SETTINGS" || input === "KEY" || input === "VAULT") {
    document.getElementById("settings-modal")?.classList.remove("hidden");
    return true;
  }
  if (input === "DENSITY" || input === "COMPACT" || input === "COMFORTABLE") {
    document.getElementById("btn-toggle-density")?.click();
    return true;
  }

  if (handleBenchmarkCommand(input)) return true;

  const ticker = normalizeCommandTicker(input);
  const pool = currentAssets;
  const found = pool.find(a => a.symbol.toUpperCase() === ticker || (a.name || "").toUpperCase() === ticker);
  if (found) {
    selectedAsset = found;
    const inspInput = document.getElementById("inspector-search-input");
    if (inspInput) inspInput.value = found.symbol;
    switchTabByIndex(3);
    renderAssetInspector();
    return true;
  }
  return false;
}

function initCommandPalette() {
  const modal = document.getElementById("command-palette-modal");
  const input = document.getElementById("command-palette-input");
  const openBtn = document.getElementById("btn-open-cmd");
  if (!modal || !input) return;
  assertInvariant(modal instanceof HTMLElement && input instanceof HTMLElement, "elements must be HTMLElement");

  const openPalette = () => {
    modal.classList.remove("hidden");
    input.value = "";
    input.focus();
    renderCommandSuggestions("");
  };

  openBtn?.addEventListener("click", openPalette);
  input.addEventListener("input", (e) => renderCommandSuggestions(e.target.value));

  input.addEventListener("keydown", (e) => {
    const results = document.getElementById("command-palette-results");
    const items = results?.querySelectorAll(".cmd-result-item") || [];
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (items.length > 0) {
        commandPaletteIndex = (commandPaletteIndex + 1) % items.length;
        updateSelectedCommandItem(items);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length > 0) {
        commandPaletteIndex = (commandPaletteIndex - 1 + items.length) % items.length;
        updateSelectedCommandItem(items);
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const selectedEl = results?.querySelector(".cmd-result-item.selected");
      const cmdToExec = selectedEl?.getAttribute("data-cmd") || input.value;
      parseAndExecuteCommand(cmdToExec);
    } else if (e.key === "Escape") {
      modal.classList.add("hidden");
    }
  });

  assertInvariant(typeof commandPaletteIndex === "number", "commandPaletteIndex must be numeric");
}

function updateSelectedCommandItem(items) {
  assertInvariant(items !== null, "items must be valid");
  assertInvariant(typeof commandPaletteIndex === "number", "commandPaletteIndex must be numeric");
  items.forEach((it, idx) => {
    it.classList.toggle("selected", idx === commandPaletteIndex);
  });
}

function getCommandPaletteCatalog() {
  const pool = currentAssets;
  assertInvariant(Array.isArray(pool), "pool must be array");
  const catalog = [
    { cmd: "1", desc: "Switch to Momentum Screener Tab", badge: "Tab" },
    { cmd: "2", desc: "Switch to Volatility Regime Matrix", badge: "Tab" },
    { cmd: "3", desc: "Switch to Liquidity Risk Screener", badge: "Tab" },
    { cmd: "4", desc: "Switch to Quantitative Asset Diagnostic", badge: "Tab" },
    { cmd: "5", desc: "Switch to Cross-Sectional Correlation & Beta Matrix", badge: "Tab" },
    { cmd: "6", desc: "Switch to Risk Parity & Perpetual Funding", badge: "Tab" },
    { cmd: "7", desc: "Switch to Statistical Arbitrage & Cointegration Pairs", badge: "Tab" },
    { cmd: "PAIRS", desc: "View Cointegration Pairs & Spread Deviation", badge: "Tab" },
    { cmd: "STATARB", desc: "View Statistical Arbitrage & Cointegration Pairs", badge: "Tab" },
    { cmd: "DIAG", desc: "Switch to Quantitative Asset Diagnostic", badge: "Tab" },
    { cmd: "OBI", desc: "View Microstructure Order Book Imbalance", badge: "Inspect" },
    { cmd: "DISPATCH PAIRS", desc: "Ask Anna AI about the current pair (optional)", badge: "AI" },
    { cmd: "DISPATCH", desc: "Ask Anna AI about risk parity & funding (optional)", badge: "AI" },
    { cmd: "CONFIG", desc: "Open data sources & settings", badge: "Settings" },
    { cmd: "KEYS", desc: "View keyboard shortcuts", badge: "Help" },
    { cmd: "DENSITY", desc: "Toggle between Compact and Comfortable row density", badge: "View" },
    { cmd: "RESET", desc: "Reset alpha score weights to default values", badge: "Action" },
    { cmd: "OVERLAY BTC", desc: "Set comparative performance benchmark to Bitcoin", badge: "Overlay" },
    { cmd: "OVERLAY ETH", desc: "Set comparative performance benchmark to Ethereum", badge: "Overlay" },
    { cmd: "OVERLAY SOL", desc: "Set comparative performance benchmark to Solana", badge: "Overlay" },
    { cmd: "OVERLAY NONE", desc: "Clear comparative performance benchmark overlay", badge: "Overlay" }
  ];

  pool.forEach(a => {
    catalog.push({
      cmd: `${a.symbol} GO`,
      desc: `Inspect ${a.name} (#${a.rank}) - ${formatCurrency(a.price_usd)}`,
      badge: "Asset"
    });
  });

  assertInvariant(catalog.length >= 13, "catalog must contain base commands and assets");
  return catalog;
}

function renderCommandSuggestions(filterText) {
  const results = document.getElementById("command-palette-results");
  if (!results) return;
  assertInvariant(results instanceof HTMLElement, "results must be HTMLElement");
  const cleanFilter = filterText.trim().toUpperCase();
  const catalog = getCommandPaletteCatalog();
  assertInvariant(Array.isArray(catalog), "catalog must be array");

  let matched = catalog;
  if (cleanFilter) {
    const norm = normalizeCommandTicker(cleanFilter);
    matched = catalog.filter(c => {
      const cmdUpper = c.cmd.toUpperCase();
      const descUpper = c.desc.toUpperCase();
      return cmdUpper.includes(cleanFilter) || descUpper.includes(cleanFilter) || (norm && cmdUpper.startsWith(norm));
    });
  }

  results.innerHTML = matched.slice(0, 14).map((m, idx) => `
    <div class="cmd-result-item ${idx === 0 ? 'selected' : ''}" data-cmd="${escapeHtml(m.cmd)}">
      <div class="cmd-item-label">
        <span style="font-weight:700;color:#93c5fd">${escapeHtml(m.cmd)}</span>
        <span style="color:#8b95a5">${escapeHtml(m.desc)}</span>
      </div>
      <span class="cmd-item-badge">${escapeHtml(m.badge)}</span>
    </div>
  `).join("");

  commandPaletteIndex = 0;
  results.querySelectorAll(".cmd-result-item").forEach(item => {
    item.addEventListener("click", () => {
      parseAndExecuteCommand(item.getAttribute("data-cmd"));
    });
  });
}


// ---------------------------------------------------------------------------
// Data sources & settings modal
// ---------------------------------------------------------------------------
function initSettingsModal() {
  const modal = document.getElementById("settings-modal");
  const openBtn = document.getElementById("btn-open-settings");
  const closeBtn = document.getElementById("btn-close-settings-modal");
  const okBtn = document.getElementById("btn-close-settings-ok");
  const clearBtn = document.getElementById("btn-clear-local-state");
  if (!modal) return;

  // v1.1 offered to store a CoinMarketCap key that was never used. Remove any copy left behind.
  try { localStorage.removeItem("cmc_alpha_pro_key"); } catch (_e) { /* storage unavailable */ }

  openBtn?.addEventListener("click", () => modal.classList.remove("hidden"));
  closeBtn?.addEventListener("click", () => modal.classList.add("hidden"));
  okBtn?.addEventListener("click", () => modal.classList.add("hidden"));
  clearBtn?.addEventListener("click", () => {
    try {
      Object.keys(localStorage).filter(k => k.startsWith("cmc_alpha_")).forEach(k => localStorage.removeItem(k));
    } catch (_e) { /* storage unavailable */ }
    quantWeights = { ...DEFAULT_WEIGHTS };
    updateWeightPills();
    applyLocalFiltersAndSort();
    showTerminalToast("Saved weights, tab and coin cleared.");
  });
}

// ---------------------------------------------------------------------------
// Tab 6: risk parity & perpetual funding
// ---------------------------------------------------------------------------
async function renderRiskAndCarryScreen() {
  await Promise.all([renderFundingTable(), renderRiskParityWeights()]);
}

const FUNDING_FLAGS = {
  CROWDED_LONGS: { cls: "long-flush", label: "Crowded longs" },
  CROWDED_SHORTS: { cls: "short-squeeze", label: "Crowded shorts" },
  NEUTRAL: { cls: "neutral", label: "Neutral" },
};

async function renderFundingTable() {
  const container = document.getElementById("funding-table-container");
  if (!container) return;
  showPanelState(container, "loading", "Loading perpetual funding…");
  let d;
  try {
    d = await callScreener("funding");
  } catch (err) {
    lastFunding = null;
    showPanelState(container, "error", `Couldn't load funding: ${errorText(err)}`, renderFundingTable);
    setSourceNote("funding-source", null);
    return;
  }
  lastFunding = d;
  const items = normalizeArray(d);
  const rows = items.map(it => {
    const flag = FUNDING_FLAGS[it.squeeze_risk] || FUNDING_FLAGS.NEUTRAL;
    const up = (it.funding_rate_pct ?? 0) >= 0;
    return `
      <tr>
        <td class="font-bold">${escapeHtml(it.symbol)}</td>
        <td class="font-mono ${up ? 'up' : 'down'}">${fmtPct(it.funding_rate_pct, 4)}</td>
        <td class="font-mono font-bold ${up ? 'up' : 'down'}">${fmtPct(it.annualized_apy, 2)}</td>
        <td class="font-mono text-muted">${formatCurrency(it.open_interest_usd)}</td>
        <td><span class="squeeze-badge ${flag.cls}">${flag.label}</span></td>
      </tr>`;
  }).join("");
  container.innerHTML = `
    <table class="funding-table font-mono">
      <thead>
        <tr><th>Asset</th><th>Funding (8h)</th><th>Annualised</th><th>Open Interest</th><th>Positioning</th></tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
  const t = d.thresholds || {};
  setSourceNote("funding-source", d, `Hourly funding × 8 and × 8,760. Crowded longs ≥ ${t.crowded_longs_apy ?? 30}%/yr, crowded shorts ≤ ${t.crowded_shorts_apy ?? -10}%/yr`);
}

async function renderRiskParityWeights() {
  const container = document.getElementById("risk-parity-weights-container");
  const varBox = document.getElementById("portfolio-var-val");
  if (!container) return;
  showPanelState(container, "loading", "Computing weights from daily returns…");
  if (varBox) varBox.textContent = "—";
  let d;
  try {
    d = await callScreener("risk_parity");
  } catch (err) {
    lastRiskParity = null;
    showPanelState(container, "error", `Couldn't compute risk parity: ${errorText(err)}`, renderRiskParityWeights);
    setSourceNote("rp-source", null);
    return;
  }
  lastRiskParity = d;
  const weights = Array.isArray(d.weights) ? d.weights : [];
  container.innerHTML = weights.map(w => {
    const pct = isNum(w.weight_pct) ? w.weight_pct : (isNum(w.weight) ? w.weight * 100 : 0);
    return `
      <div class="erc-weight-row font-mono" title="${escapeHtml(w.symbol)}: daily σ ${isNum(w.volatility) ? (w.volatility * 100).toFixed(2) + "%" : "—"}">
        <span class="erc-symbol">${escapeHtml(w.symbol)}</span>
        <div class="erc-bar-track"><div class="erc-bar-fill" style="width: ${Math.min(100, pct)}%;"></div></div>
        <span class="erc-weight-val">${pct.toFixed(1)}%</span>
      </div>`;
  }).join("") || stateHtml("empty", "No coins had enough history.", false);

  if (varBox) {
    varBox.textContent = isNum(d.var_95_per_10k_usd)
      ? `-${formatCurrency(d.var_95_per_10k_usd)} per $10k (${(d.portfolio_var_95 * 100).toFixed(2)}%)`
      : "—";
  }
  const lb = document.getElementById("rp-lookback");
  if (lb) lb.textContent = `${d.lookback_days}-day vol`;
  const extra = [];
  if (isNum(d.equal_weight_var_95)) extra.push(`equal-weight VaR ${(d.equal_weight_var_95 * 100).toFixed(2)}%`);
  if ((d.skipped || []).length) extra.push(`skipped (no history): ${d.skipped.join(", ")}`);
  setSourceNote("rp-source", d, extra.join(" · "));
}

async function dispatchAnnaQuantBrief() {
  if (!lastRiskParity || !lastFunding) await renderRiskAndCarryScreen();
  if (!lastRiskParity && !lastFunding) {
    showTerminalToast("Risk parity and funding data aren't loaded, so there is nothing to explain yet.", "error");
    return;
  }
  const parts = [];
  if (lastRiskParity) {
    const w = (lastRiskParity.weights || []).map(x => `${x.symbol} ${fmtNum(x.weight_pct, 1)}% (daily σ ${fmtNum((x.volatility ?? NaN) * 100, 2)}%)`).join(", ");
    parts.push(`Inverse-volatility weights over ${lastRiskParity.lookback_days} days: ${w}. ` +
      `Portfolio 1-day 95% VaR ${fmtNum(lastRiskParity.portfolio_var_95 * 100, 2)}% (-$${fmtNum(lastRiskParity.var_95_per_10k_usd, 2)} per $10k); ` +
      `equal-weight VaR ${fmtNum(lastRiskParity.equal_weight_var_95 * 100, 2)}%.`);
  }
  if (lastFunding) {
    const rows = normalizeArray(lastFunding).map(f => `${f.symbol} ${fmtNum(f.annualized_apy, 1)}%/yr${f.squeeze_risk !== "NEUTRAL" ? ` (${f.squeeze_risk})` : ""}`).join(", ");
    parts.push(`Hyperliquid annualised funding: ${rows}.`);
  }
  const promptText = `${parts.join(" ")} Explain what these numbers say about portfolio risk and positioning, and how a delta-neutral funding trade would be sized. Use only these numbers.`;
  routeToAICopilotWithPrompt(promptText, "RISK PARITY & FUNDING");
}

// ---------------------------------------------------------------------------
// Tab 7: pairs (Engle-Granger cointegration)
// ---------------------------------------------------------------------------
function renderSpreadChartSVG(container, history, zCurrent) {
  assertInvariant(container instanceof HTMLElement, "container must be HTMLElement");
  assertInvariant(Array.isArray(history), "history must be array");
  if (!history || history.length === 0) return;
  const w = 560;
  const h = 200;
  const pad = 24;
  const maxZ = 3.0;
  const minZ = -3.0;
  const scaleY = (z) => pad + ((maxZ - Math.max(minZ, Math.min(maxZ, z))) / (maxZ - minZ)) * (h - 2 * pad);
  const scaleX = (idx) => pad + (idx / (history.length - 1)) * (w - 2 * pad);
  const yUpper = scaleY(2.0);
  const yZero = scaleY(0.0);
  const yLower = scaleY(-2.0);
  const pts = history.map((pt, i) => `${scaleX(i).toFixed(1)},${scaleY(pt.z).toFixed(1)}`).join(" ");
  const lastX = scaleX(history.length - 1).toFixed(1);
  const lastY = scaleY(zCurrent).toFixed(1);

  container.innerHTML = `
    <svg viewBox="0 0 ${w} ${h}" class="spread-svg" style="width:100%;height:100%;display:block;">
      <line x1="${pad}" y1="${yUpper}" x2="${w - pad}" y2="${yUpper}" stroke="rgba(239,68,68,0.4)" stroke-dasharray="4,4" stroke-width="1.2"/>
      <text x="${pad + 4}" y="${yUpper - 4}" fill="#f87171" font-size="9" font-family="JetBrains Mono">+2.0σ Short Barrier</text>
      <line x1="${pad}" y1="${yZero}" x2="${w - pad}" y2="${yZero}" stroke="rgba(255,255,255,0.15)" stroke-width="1"/>
      <text x="${pad + 4}" y="${yZero - 4}" fill="#94a3b8" font-size="9" font-family="JetBrains Mono">0.0σ Equilibrium</text>
      <line x1="${pad}" y1="${yLower}" x2="${w - pad}" y2="${yLower}" stroke="rgba(34,197,94,0.4)" stroke-dasharray="4,4" stroke-width="1.2"/>
      <text x="${pad + 4}" y="${yLower + 12}" fill="#4ade80" font-size="9" font-family="JetBrains Mono">-2.0σ Long Barrier</text>
      <polyline points="${pts}" fill="none" stroke="#3b82f6" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="${lastX}" cy="${lastY}" r="4.5" fill="#60a5fa" stroke="#0a0e17" stroke-width="2"/>
    </svg>`;
}


const SIGNAL_BADGE = {
  SHORT_SPREAD: { cls: "short-spread", label: "SHORT SPREAD" },
  LONG_SPREAD: { cls: "long-spread", label: "LONG SPREAD" },
  EQUILIBRIUM: { cls: "equilibrium", label: "IN RANGE" },
  NOT_COINTEGRATED: { cls: "not-cointegrated", label: "NOT COINTEGRATED" },
};

function setPairMetrics(d) {
  const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
  if (!d) {
    ["pair-beta-val", "pair-zscore-val", "pair-halflife-val", "pair-pval-val"].forEach(id => set(id, "—"));
    set("pairs-stationarity-tag", "ADF: —");
    set("pairs-decay-rate", "—");
    set("pairs-lookback", "—");
    return;
  }
  set("pair-beta-val", fmtNum(d.hedge_ratio_beta, 4));
  set("pair-zscore-val", isNum(d.spread_zscore) ? `${d.spread_zscore >= 0 ? "+" : ""}${d.spread_zscore.toFixed(2)}σ` : "—");
  set("pair-halflife-val", isNum(d.half_life_days) ? `${d.half_life_days.toFixed(1)} days` : "n/a (not mean-reverting)");
  set("pair-pval-val", isNum(d.adf_tstat) ? `${d.adf_tstat.toFixed(3)} (${d.significance})` : "—");
  const cv = d.critical_values || {};
  set("pairs-stationarity-tag", isNum(d.adf_tstat)
    ? `ADF t = ${d.adf_tstat.toFixed(2)} · ${d.is_stationary ? `cointegrated at ${d.significance}` : `not significant (5% needs ≤ ${cv["5%"] ?? -3.34})`}`
    : "ADF: —");
  set("pairs-decay-rate", isNum(d.half_life_days) && d.half_life_days > 0 ? `OU λ ${(Math.LN2 / d.half_life_days).toFixed(3)}/day` : "no mean reversion");
  set("pairs-lookback", `${d.lookback_days} days (chart: last ${(d.spread_history || []).length})`);
}

function setPairLegs(d, errorMessage) {
  const legA = document.getElementById("pair-leg-a");
  const legB = document.getElementById("pair-leg-b");
  const badge = document.getElementById("pair-signal-badge");
  if (!legA || !legB) return;
  const sig = d ? (d.signal || "NOT_COINTEGRATED") : null;
  const meta = sig ? (SIGNAL_BADGE[sig] || SIGNAL_BADGE.NOT_COINTEGRATED) : { cls: "", label: "NO DATA" };
  if (badge) {
    badge.textContent = meta.label;
    badge.className = `badge-status-pill font-mono ${meta.cls}`;
  }
  legA.className = "sizing-leg";
  legB.className = "sizing-leg";
  if (!d) {
    legA.textContent = errorMessage || "—";
    legB.textContent = "";
    return;
  }
  const beta = Math.abs(d.hedge_ratio_beta);
  const gross = 10000;
  const notionalA = gross / (1 + beta);
  const notionalB = gross - notionalA;
  const fmt = v => formatCurrency(Math.round(v));
  if (sig === "SHORT_SPREAD") {
    legA.textContent = `Sell ${fmt(notionalA)} ${d.asset_a}`;
    legA.className = "sizing-leg leg-a";
    legB.textContent = `Buy ${fmt(notionalB)} ${d.asset_b} (β ${beta.toFixed(4)})`;
    legB.className = "sizing-leg leg-b";
  } else if (sig === "LONG_SPREAD") {
    legA.textContent = `Buy ${fmt(notionalA)} ${d.asset_a}`;
    legA.className = "sizing-leg leg-b";
    legB.textContent = `Sell ${fmt(notionalB)} ${d.asset_b} (β ${beta.toFixed(4)})`;
    legB.className = "sizing-leg leg-a";
  } else if (sig === "EQUILIBRIUM") {
    legA.textContent = "Cointegrated, but the spread is inside ±2σ: no entry.";
    legB.textContent = "An entry needs |z| ≥ 2.";
  } else {
    legA.textContent = "The spread isn't stationary at 5%, so there is no pair trade.";
    legB.textContent = "Pick a significant pair from the scan below.";
  }
}

async function renderPairsScreen(selectedPair) {
  const sel = document.getElementById("select-coint-pair");
  const pairKey = String(selectedPair || (sel && sel.value) || "SOL/ETH").toUpperCase();
  const chartBox = document.getElementById("pairs-spread-chart");
  if (!chartBox) return;

  showPanelState(chartBox, "loading", `Testing ${pairKey} for cointegration…`);
  let d;
  try {
    d = await callScreener("pairs_arbitrage", { pair: pairKey });
  } catch (err) {
    lastPair = null;
    showPanelState(chartBox, "error", `Couldn't test ${pairKey}: ${errorText(err)}`, () => renderPairsScreen(pairKey));
    setPairMetrics(null);
    setPairLegs(null, "No data for this pair.");
    setSourceNote("pairs-source", null);
    return;
  }
  lastPair = d;
  const hist = Array.isArray(d.spread_history) ? d.spread_history.filter(p => isNum(p.z)) : [];
  if (hist.length >= 2) renderSpreadChartSVG(chartBox, hist, d.spread_zscore);
  else showPanelState(chartBox, "empty", "Not enough history to chart the spread.");
  setPairMetrics(d);
  setPairLegs(d);
  setSourceNote("pairs-source", d, d.method || "");
}

async function loadPairsScan() {
  const box = document.getElementById("pairs-scan-container");
  const sel = document.getElementById("select-coint-pair");
  if (!box) return;
  showPanelState(box, "loading", "Scanning every pair of the 8 largest perp-listed coins…");
  let d;
  try {
    d = await callScreener("pairs_scan");
  } catch (err) {
    showPanelState(box, "error", `Pair scan failed: ${errorText(err)}`, loadPairsScan);
    return;
  }
  const rows = Array.isArray(d.pairs) ? d.pairs : [];
  if (sel && rows.length) {
    const current = sel.value;
    sel.innerHTML = rows.map(r => `<option value="${escapeHtml(r.pair)}">${escapeHtml(r.pair)} · t ${fmtNum(r.adf_tstat, 2)} (${escapeHtml(r.significance)})</option>`).join("");
    if (rows.some(r => r.pair === current)) sel.value = current;
    else {
      const opt = document.createElement("option");
      opt.value = current; opt.textContent = current;
      sel.insertBefore(opt, sel.firstChild);
      sel.value = current;
    }
  }
  box.innerHTML = `
    <table class="pairs-scan-table font-mono">
      <thead><tr><th>Pair</th><th>ADF t</th><th>Significance</th><th>Spread z</th><th>Half-life</th><th>Signal</th></tr></thead>
      <tbody>${rows.map(r => {
        const meta = SIGNAL_BADGE[r.signal] || SIGNAL_BADGE.NOT_COINTEGRATED;
        return `<tr data-pair="${escapeHtml(r.pair)}" tabindex="0">
          <td class="font-bold">${escapeHtml(r.pair)}</td>
          <td>${fmtNum(r.adf_tstat, 2)}</td>
          <td>${escapeHtml(r.significance)}</td>
          <td>${isNum(r.spread_zscore) ? `${r.spread_zscore >= 0 ? "+" : ""}${r.spread_zscore.toFixed(2)}` : "—"}</td>
          <td>${isNum(r.half_life_days) ? r.half_life_days.toFixed(1) + " d" : "—"}</td>
          <td><span class="badge-status-pill ${meta.cls}">${meta.label}</span></td>
        </tr>`;
      }).join("")}</tbody>
    </table>`;
  setSourceNote("pairs-scan-source", d, `${d.lookback_days}-day log prices · 1% ≤ ${d.critical_values?.["1%"]}, 5% ≤ ${d.critical_values?.["5%"]}`);
  box.querySelectorAll("tr[data-pair]").forEach(tr => {
    const pick = () => {
      const p = tr.getAttribute("data-pair");
      if (sel) sel.value = p;
      renderPairsScreen(p);
    };
    tr.addEventListener("click", pick);
    tr.addEventListener("keydown", e => { if (e.key === "Enter") pick(); });
  });
}

function loadPairsTab() {
  renderPairsScreen();
  loadPairsScan();
}

async function dispatchAnnaStatArb() {
  if (!lastPair) await renderPairsScreen();
  const d = lastPair;
  if (!d) {
    showTerminalToast("No pair result is loaded, so there is nothing to explain yet.", "error");
    return;
  }
  const promptText = `Engle-Granger test for ${d.pair} over ${d.lookback_days} days: hedge ratio β ${fmtNum(d.hedge_ratio_beta, 4)}, ` +
    `ADF t-statistic ${fmtNum(d.adf_tstat, 3)} (significance: ${d.significance}; 5% critical value ${d.critical_values?.["5%"]}), ` +
    `current spread z ${fmtNum(d.spread_zscore, 2)}, half-life ${isNum(d.half_life_days) ? d.half_life_days.toFixed(1) + " days" : "n/a"}, signal ${d.signal}. ` +
    `Explain what this means for a mean-reversion pair trade, including when not to trade it. Use only these numbers.`;
  routeToAICopilotWithPrompt(promptText, `PAIR ${d.pair}`);
}

// ---------------------------------------------------------------------------
// Tab 8: optional AI commentary
// ---------------------------------------------------------------------------
function routeToAICopilotWithPrompt(promptText, targetLabel) {
  assertInvariant(typeof promptText === "string" && promptText.length > 0, "promptText must be non-empty string");
  assertInvariant(typeof targetLabel === "string", "targetLabel must be string");

  // 1. Switch active tab to Tab 8 (AI Alpha Copilot)
  const tabBtn = document.querySelector('[data-tab="tab-ai-copilot"]');
  if (tabBtn) {
    tabBtn.click();
  }

  // 2. Inject tailored quantitative prompt into textarea
  const promptInput = document.getElementById("input-ai-terminal-prompt");
  if (promptInput) {
    promptInput.value = promptText;
  }

  // 3. Update target context label
  const contextLabel = document.getElementById("ai-active-asset-label");
  if (contextLabel) {
    contextLabel.textContent = `Target Context: ${targetLabel}`;
  }

  // 4. Trigger AI Copilot synthesis immediately
  runAICopilotSynthesis();

  // 5. Scroll smoothly to the AI output card so user sees live output
  setTimeout(() => {
    const outputCard = document.querySelector(".ai-terminal-output-card");
    if (outputCard && typeof outputCard.scrollIntoView === "function") {
      outputCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, 100);
}

function updateAICopilotContextLabel() {
  const label = document.getElementById("ai-active-asset-label");
  if (!label) return;
  assertInvariant(label !== null, "context label must exist");
  const sym = selectedAsset ? selectedAsset.symbol : "UNIVERSE";
  label.textContent = `Target Context: ${sym} · LIVE SCREENER`;
  assertInvariant(label.textContent.length > 0, "label content must be set");
}


// A compact, factual snapshot of what the app has loaded, for the model.
function buildMarketContext(promptText) {
  const lines = [];
  if (lastBreadth) {
    lines.push(`Market (CoinGecko, ${fmtUtc(lastBreadth.as_of)}): total cap ${formatCurrency(lastBreadth.total_market_cap_usd)}, ` +
      `24h volume ${formatCurrency(lastBreadth.total_volume_24h_usd)}, BTC dominance ${fmtNum(lastBreadth.btc_dominance_percentage, 1)}%, ` +
      `${lastBreadth.advances_count} up / ${lastBreadth.declines_count} down over 24h.`);
  }
  if (currentAssets.length) {
    const top = [...currentAssets].sort((a, b) => a.rank - b.rank).slice(0, 10);
    lines.push("Top coins by Alpha Score (score, 24h, 7d, 24h volume): " +
      top.map(a => `${a.symbol} ${a.momentum_score.toFixed(2)}, ${fmtPct(a.percent_change_24h)}, ${fmtPct(a.percent_change_7d)}, ${formatCurrency(a.volume_24h_usd)}`).join("; ") + ".");
  }
  const mentioned = new Set((String(promptText).toUpperCase().match(/\b[A-Z0-9]{2,10}\b/g) || []));
  const extra = rawAssets.filter(a => mentioned.has(a.symbol) && !(currentAssets.slice(0, 10).some(t => t.symbol === a.symbol)));
  extra.slice(0, 5).forEach(a => {
    lines.push(`${a.symbol}: price ${formatCurrency(a.price_usd)}, 24h ${fmtPct(a.percent_change_24h)}, 7d ${fmtPct(a.percent_change_7d)}, ` +
      `24h volume ${formatCurrency(a.volume_24h_usd)}, 24h-range vol ${isNum(a.parkinson_vol) ? (a.parkinson_vol * 100).toFixed(2) + "%" : "n/a"}.`);
  });
  if (selectedAsset) lines.push(`Selected coin: ${selectedAsset.symbol}.`);
  if (lastFunding) {
    const crowded = normalizeArray(lastFunding).filter(f => f.squeeze_risk !== "NEUTRAL").map(f => `${f.symbol} ${fmtNum(f.annualized_apy, 1)}%/yr`);
    lines.push(`Hyperliquid funding flags: ${crowded.length ? crowded.join(", ") : "none"}.`);
  }
  if (lastRiskParity) lines.push(`Risk-parity basket 1-day 95% VaR: ${fmtNum(lastRiskParity.portfolio_var_95 * 100, 2)}%.`);
  if (lastPair) lines.push(`Last pair test: ${lastPair.pair}, ADF t ${fmtNum(lastPair.adf_tstat, 2)} (${lastPair.significance}), z ${fmtNum(lastPair.spread_zscore, 2)}.`);
  return lines.length ? lines.join("\n") : "No market data has loaded in the app yet.";
}

async function runAICopilotSynthesis() {
  const promptInput = document.getElementById("input-ai-terminal-prompt");
  const responseBody = document.getElementById("ai-terminal-response-body");
  const spinner = document.getElementById("ai-copilot-spinner");
  const runBtn = document.getElementById("btn-run-ai-copilot");
  const sourceBadge = document.getElementById("ai-source-badge");
  if (!promptInput || !responseBody) return;

  const promptText = (promptInput.value || "").trim();
  if (!promptText) return;

  await runtimeReady;
  aiHasOutput = false;
  if (!llmAvailable()) {
    if (sourceBadge) sourceBadge.textContent = "AI unavailable";
    responseBody.textContent = "Anna's language model isn't available in this session, so there is no AI commentary. Every other screen in this app works without it.";
    return;
  }

  if (runBtn) runBtn.disabled = true;
  if (spinner) spinner.style.display = "inline-block";
  if (sourceBadge) sourceBadge.textContent = "Anna AI";
  responseBody.textContent = "Asking Anna's model…";

  const messages = [
    {
      role: "system",
      content: {
        type: "text",
        text: "You explain crypto market statistics computed by the CMC Alpha Terminal app. Use only the numbers in the market context and the question. " +
          "If a number you would need isn't there, say it isn't available; never estimate or invent one. Be concise, use plain markdown, and note that this is not investment advice.",
      },
    },
    { role: "user", content: { type: "text", text: `[Market context]\n${buildMarketContext(promptText)}\n\n[Question]\n${promptText}` } },
  ];

  try {
    const aiText = await callAnnaLLM(messages, 800);
    if (aiText && aiText.trim()) {
      responseBody.textContent = aiText.trim();
      aiHasOutput = true;
    } else {
      responseBody.textContent = "The model returned an empty answer.";
    }
  } catch (err) {
    if (sourceBadge) sourceBadge.textContent = "AI error";
    responseBody.textContent = `The model request failed: ${errorText(err)}`;
  } finally {
    if (runBtn) runBtn.disabled = false;
    if (spinner) spinner.style.display = "none";
  }
}

async function dispatchAICopilotToAnnaChat() {
  const responseBody = document.getElementById("ai-terminal-response-body");
  const dispatchBtn = document.getElementById("btn-dispatch-ai-chat");
  if (!responseBody || !dispatchBtn) return;

  const text = (responseBody.textContent || "").trim();
  if (!aiHasOutput || !text) {
    showTerminalToast("Run the AI commentary first; there is nothing to send yet.", "error");
    return;
  }

  const promptInput = document.getElementById("input-ai-terminal-prompt");
  const query = promptInput ? promptInput.value.trim() : "Market question";
  const formattedMsg = `### CMC Alpha Terminal · AI commentary (${query})\n\n${text}\n\n*From CMC Alpha Terminal v${APP_VERSION}. Data: CoinGecko and Hyperliquid public APIs. Not investment advice.*`;

  const originalContent = dispatchBtn.innerHTML;
  dispatchBtn.disabled = true;
  dispatchBtn.innerHTML = `<span>Sending…</span>`;
  const sent = await safeDispatchChatMessage(formattedMsg);
  dispatchBtn.classList.add("btn-dispatched");
  dispatchBtn.innerHTML = sent ? `<span>✓ Sent to Anna chat</span>` : `<span>Copied to clipboard</span>`;
  showTerminalToast(sent ? "Sent to Anna chat." : "Anna chat isn't available here; the text was copied to your clipboard.");
  setTimeout(() => {
    dispatchBtn.classList.remove("btn-dispatched");
    dispatchBtn.innerHTML = originalContent;
    dispatchBtn.disabled = false;
  }, 2500);
}

function initAICopilot() {
  const runBtn = document.getElementById("btn-run-ai-copilot");
  const dispatchBtn = document.getElementById("btn-dispatch-ai-chat");
  const chips = document.querySelectorAll(".ai-query-chip");
  const promptInput = document.getElementById("input-ai-terminal-prompt");
  assertInvariant(chips.length > 0, "must have preset chips");
  assertInvariant(runBtn !== null, "run button must exist");

  runBtn.addEventListener("click", () => {
    runAICopilotSynthesis();
  });

  if (dispatchBtn) {
    dispatchBtn.addEventListener("click", () => {
      dispatchAICopilotToAnnaChat();
    });
  }

  chips.forEach(chip => {
    chip.addEventListener("click", () => {
      chips.forEach(c => c.classList.remove("active"));
      chip.classList.add("active");
      const prompt = chip.getAttribute("data-prompt");
      if (prompt && promptInput) {
        promptInput.value = prompt;
        runAICopilotSynthesis();
      }
    });
  });
}


// ---------------------------------------------------------------------------
// Navigation and boot. Each tab loads the first time it is opened.
// ---------------------------------------------------------------------------
const TAB_LOADERS = {
  "tab-momentum": () => { if (rawAssets.length === 0 && !momentumError) renderMomentumScreen(); },
  "tab-volatility": renderVolatilityRegimes,
  "tab-liquidity": renderLiquidityDepth,
  "tab-inspector": renderAssetInspector,
  "tab-correlation": renderCorrelationHeatmap,
  "tab-risk-parity": renderRiskAndCarryScreen,
  "tab-pairs": loadPairsTab,
};

function onTabShown(tabId) {
  if (tabId === "tab-ai-copilot") { updateAICopilotContextLabel(); return; }
  if (tabId === "tab-inspector") {
    const want = normalizeCommandTicker(document.getElementById("inspector-search-input")?.value || "BTC") || "BTC";
    if (want !== lastInspected) renderAssetInspector();
    return;
  }
  if (loadedTabs.has(tabId)) return;
  loadedTabs.add(tabId);
  const loader = TAB_LOADERS[tabId];
  if (loader) loader();
}

document.querySelectorAll(".nav-tab").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".nav-tab").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".terminal-panel").forEach(p => p.classList.remove("active"));
    btn.classList.add("active");
    const target = btn.getAttribute("data-tab");
    const panel = document.getElementById(target);
    if (panel) panel.classList.add("active");
    persistWorkspaceState("cmc_alpha_active_tab", target);
    onTabShown(target);
  });
});

window.addEventListener("DOMContentLoaded", () => {
  initTableSorting();
  initDensityToggle();
  initWeightsModal();
  initMethodologyModal();
  initConnectionPopover();
  initExportUtilities();
  initSearchAndFilterEvents();
  initAnnaChatIntegration();
  initKeyboardEngine();
  initSettingsModal();
  initCommandPalette();
  initAICopilot();

  document.getElementById("btn-refresh-volatility")?.addEventListener("click", renderVolatilityRegimes);
  document.getElementById("btn-refresh-liquidity")?.addEventListener("click", renderLiquidityDepth);
  document.getElementById("btn-search-asset")?.addEventListener("click", renderAssetInspector);
  document.getElementById("benchmark-overlay-select")?.addEventListener("change", () => {
    if (lastInspected) renderInteractiveChart(lastInspected);
  });
  document.getElementById("btn-refresh-risk-parity")?.addEventListener("click", renderRiskAndCarryScreen);
  document.getElementById("btn-dispatch-anna")?.addEventListener("click", dispatchAnnaQuantBrief);
  document.getElementById("btn-footer-dispatch")?.addEventListener("click", dispatchAnnaQuantBrief);
  document.getElementById("filter-alpha-mode")?.addEventListener("change", onAlphaModeChange);
  document.getElementById("kyle-order-size-select")?.addEventListener("change", () => {
    if (inspectorDepth) renderSlippageMatrix(inspectorDepth);
  });
  document.getElementById("select-coint-pair")?.addEventListener("change", (e) => renderPairsScreen(e.target.value));
  document.getElementById("btn-dispatch-stat-arb")?.addEventListener("click", dispatchAnnaStatArb);
  document.getElementById("inspector-search-input")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      renderAssetInspector();
    }
  });

  // Restores weights and the saved coin; clicking the saved tab loads that tab.
  initWorkspacePersistence();
  updateWeightPills();

  // The momentum universe feeds the palette, the AI context and the ribbon's neighbours,
  // so it always loads. Everything else waits until its tab is opened.
  loadedTabs.add("tab-momentum");
  renderMomentumScreen();
  renderBreadthRibbon();
  const active = document.querySelector(".nav-tab.active")?.getAttribute("data-tab");
  if (active && active !== "tab-momentum") onTabShown(active);
});
