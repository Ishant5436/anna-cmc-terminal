// Drives the bundle in Chromium against tests/e2e/server.py.
//   node tests/e2e/run_e2e.mjs [screenshot-dir]
// Exits non-zero if any check fails.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8765 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}/index.html`;
const SHOTS = process.argv[2] || null;

let failures = 0;
let passes = 0;
function check(name, cond, detail = "") {
  if (cond) { passes++; console.log(`  ok   ${name}`); }
  else { failures++; console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ""}`); }
}

async function startServer() {
  const proc = spawn("python3", [path.join(HERE, "server.py"), String(PORT)], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve, reject) => {
    proc.stdout.on("data", d => { if (String(d).includes("serving")) resolve(); });
    proc.on("exit", code => reject(new Error(`server exited ${code}`)));
  });
  return proc;
}

async function openPage(browser, mode) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  // Resource failures are checked by URL below; the fonts are blocked on purpose and
  // anna-tool-ids.js is written by the Anna host at install time.
  page.on("console", m => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(m.text()); });
  page.on("response", r => {
    if (r.status() >= 400 && !r.url().endsWith("/anna-tool-ids.js")) errors.push(`${r.status()} ${r.url()}`);
  });
  await page.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());
  await page.goto(`${BASE}?mode=${mode}`);
  return { page, context, errors };
}

const text = (page, sel) => page.locator(sel).first().innerText();
const tab = (page, n) => page.locator(".nav-tab").nth(n - 1).click();
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: false }); };

// Text that sits in data slots (not labels, selects or modals).
async function dataText(page) {
  return page.evaluate(() => {
    const sel = [".market-ribbon", "#momentum-tbody", "#detail-price", "#detail-24h", "#detail-score-fraction", ".factor-val",
      "#detail-parkinson-val", "#detail-turnover-val", "#volatility-tbody", "#liquidity-tbody",
      "#inspector-content", "#correlation-matrix-container", "#funding-table-container", "#risk-parity-weights-container",
      "#portfolio-var-val", "#pairs-spread-chart", ".pair-metrics-grid", "#pair-leg-a", "#pair-leg-b", "#pairs-scan-container"];
    return sel.map(s => [...document.querySelectorAll(s)].map(e => e.innerText).join(" ")).join("\n");
  });
}

async function scenarioOk(browser) {
  console.log("scenario: ok");
  const { page, context, errors } = await openPage(browser, "ok");
  await page.waitForSelector("#momentum-tbody tr[data-symbol]");
  await page.waitForFunction(() => document.getElementById("ribbon-mcap").innerText !== "—");

  const rows = await page.locator("#momentum-tbody tr[data-symbol]").count();
  check("momentum table has rows from the snapshot", rows >= 10, `rows=${rows}`);
  check("ribbon market cap is CoinGecko's total", (await text(page, "#ribbon-mcap")) === "$1.73T", await text(page, "#ribbon-mcap"));
  check("ribbon BTC dominance", (await text(page, "#ribbon-btc-dom")) === "53.9%", await text(page, "#ribbon-btc-dom"));
  check("ribbon breadth counts", (await text(page, "#ribbon-breadth")).startsWith("7 up / 28 down"), await text(page, "#ribbon-breadth"));
  check("footer says live", (await text(page, "#footer-feed-mode")).includes("live"));
  check("source note names CoinGecko", (await text(page, "#momentum-last-updated")).includes("CoinGecko"));
  const firstRank = await text(page, "#momentum-tbody tr[data-symbol] td");
  check("rows are ranked by the shown score", firstRank.trim() === "#1", firstRank);
  const scores = await page.$$eval("#momentum-tbody .alpha-num", els => els.map(e => parseFloat(e.innerText)));
  check("default sort is by rank, so scores descend", scores.every((s, i) => i === 0 || s <= scores[i - 1]), scores.slice(0, 5).join(","));

  await page.locator("#momentum-tbody tr[data-symbol='BTC']").click();
  check("detail pane shows the clicked coin", (await text(page, "#detail-symbol")) === "BTC");
  check("detail price is real", (await text(page, "#detail-price")) === "$46,543.00", await text(page, "#detail-price"));
  check("turnover tier comes from the Executa", ["DEEP", "LIQUID", "THIN"].includes(await text(page, "#detail-slippage-pill")));
  await shot(page, "1-momentum");

  await page.selectOption("#filter-alpha-mode", "neutral");
  await page.waitForFunction(() => document.getElementById("filter-result-count").innerText.includes("beta-neutral"));
  const neutralRows = await page.locator("#momentum-tbody tr[data-symbol]").count();
  check("beta-neutral mode keeps only coins with a beta", neutralRows > 0 && neutralRows <= 12, `rows=${neutralRows}`);
  await page.selectOption("#filter-alpha-mode", "raw");

  await page.selectOption("#filter-universe", "25");
  const capRows = await page.locator("#momentum-tbody tr[data-symbol]").count();
  check("universe filter narrows the table", capRows <= 25 && capRows < rows, `rows=${capRows}`);
  await page.selectOption("#filter-universe", "100");

  await tab(page, 2);
  await page.waitForSelector("#volatility-tbody .vol-sigma-val");
  const btcVol = await page.locator("#volatility-tbody tr").filter({ hasText: "Bitcoin" }).locator(".vol-sigma-val").innerText();
  check("BTC 14-day Parkinson σ matches the Executa", btcVol.startsWith("5.98%"), btcVol);
  check("volatility source note", (await text(page, "#volatility-source")).includes("Hyperliquid"));
  await shot(page, "2-volatility");

  await tab(page, 3);
  await page.waitForSelector("#liquidity-tbody tr td.font-bold");
  check("liquidity rows", (await page.locator("#liquidity-tbody tr").count()) === 12);

  await tab(page, 4);
  await page.waitForSelector("#inspector-hero-banner .hero-price");
  check("inspector price", (await text(page, "#inspector-hero-banner .hero-price")) === "$46,543.00");
  await page.waitForSelector("#inspector-chart-container .chart-svg");
  check("chart drawn from daily candles", (await text(page, ".chart-subtitle")).includes("to 2026-12-1"), await text(page, ".chart-subtitle"));
  check("order-book impact has the 4 sizes", (await page.locator(".slippage-table tbody tr").count()) === 4);
  check("L2 book shows 5 bid levels", (await page.locator(".l2-depth-table").first().locator("tbody tr").count()) === 5);
  check("risk grid shows VaR per $10k", (await text(page, "#quant-risk-grid")).includes("per $10k"));
  await page.selectOption("#benchmark-overlay-select", "ETH");
  await page.waitForFunction(() => document.querySelector(".chart-subtitle")?.innerText.includes("vs ETH"));
  check("ETH overlay rebased", (await text(page, ".chart-subtitle")).includes("rebased to 100 vs ETH"));
  await page.locator(".timeframe-btn[data-tf='1Y']").click();
  await page.waitForFunction(() => document.querySelector(".timeframe-btn.active")?.dataset.tf === "1Y" && document.querySelector(".chart-svg"));
  await shot(page, "4-inspector");

  await page.fill("#inspector-search-input", "SOL");
  await page.click("#btn-search-asset");
  await page.waitForFunction(() => document.querySelector(".hero-symbol")?.innerText === "SOL");
  await page.waitForSelector("#l2-microstructure-container .data-state");
  check("SOL book missing from the snapshot is reported, not invented", (await text(page, "#l2-microstructure-container")).includes("Order book unavailable"));
  await page.waitForSelector("#quant-risk-grid .risk-metric-card");
  check("SOL risk still computed", (await text(page, "#quant-risk-grid")).toLowerCase().includes("beta to btc"));

  await tab(page, 5);
  await page.waitForSelector(".correlation-table");
  const diag = await page.$$eval(".correlation-cell.corr-diagonal", els => els.map(e => e.innerText));
  check("correlation diagonal is 1.00", diag.length >= 5 && diag.every(v => v === "1.00"), diag.join(","));
  await shot(page, "5-correlation");

  await tab(page, 6);
  await page.waitForSelector(".funding-table tbody tr");
  check("funding rows", (await page.locator(".funding-table tbody tr").count()) >= 10);
  check("crowded shorts flagged", (await text(page, "#funding-table-container")).includes("Crowded shorts"));
  await page.waitForSelector(".erc-weight-row");
  const w = await page.$$eval(".erc-weight-val", els => els.reduce((s, e) => s + parseFloat(e.innerText), 0));
  check("risk-parity weights add to 100%", Math.abs(w - 100) < 0.6, String(w));
  check("VaR shown per $10k", (await text(page, "#portfolio-var-val")).includes("per $10k"));
  await shot(page, "6-risk-parity");

  await tab(page, 7);
  await page.waitForSelector("#pairs-spread-chart svg");
  check("SOL/ETH is not cointegrated in this snapshot", (await text(page, "#pair-signal-badge")) === "NOT COINTEGRATED");
  check("no p-value is shown", !(await text(page, ".pair-metrics-grid")).toLowerCase().includes("p-val"));
  await page.waitForSelector(".pairs-scan-table tbody tr");
  const scanRows = await page.locator(".pairs-scan-table tbody tr").count();
  check("pair scan lists pairs", scanRows >= 10, String(scanRows));
  await page.locator(".pairs-scan-table tbody tr").first().click();
  await page.waitForFunction(() => document.getElementById("pair-signal-badge").innerText !== "NOT COINTEGRATED");
  check("top scan pair is significant", (await text(page, "#pairs-stationarity-tag")).includes("cointegrated at"), await text(page, "#pairs-stationarity-tag"));
  await shot(page, "7-pairs");

  await tab(page, 8);
  check("AI does not run until asked", await page.evaluate(() => window.__llm === undefined));
  await page.click("#btn-run-ai-copilot");
  await page.waitForFunction(() => document.getElementById("ai-terminal-response-body").innerText.includes("E2E model reply."));
  const ctx = await page.evaluate(() => window.__llm[1].content.text);
  check("AI context carries the loaded numbers", ctx.includes("Top coins by Alpha Score") && ctx.includes("$1.73T"));
  await page.click("#btn-dispatch-ai-chat");
  await page.waitForFunction(() => typeof window.__chat === "string");
  check("send to Anna chat", (await page.evaluate(() => window.__chat)).includes("E2E model reply."));

  const calls = await page.evaluate(() => window.__calls);
  check("no Executa call returned an unknown action", calls.every(Boolean));
  check("no page errors", errors.length === 0, errors.join(" | "));
  await context.close();
}

async function scenarioFail(browser, mode) {
  console.log(`scenario: ${mode}`);
  const { page, context, errors } = await openPage(browser, mode);
  await page.waitForSelector("#momentum-tbody .data-state-error");
  check("momentum shows the error", (await text(page, "#momentum-tbody")).includes("Couldn't load market data"));
  check("retry offered", (await page.locator("#momentum-tbody .data-retry").count()) === 1);
  check("status reflects the failure", mode === "reject"
    ? (await text(page, "#host-label")) === "Tool error"
    : (await text(page, "#host-label")).startsWith("Live"), await text(page, "#host-label"));
  for (const n of [2, 3, 4, 5, 6, 7]) {
    await tab(page, n);
  }
  await page.waitForSelector("#pairs-spread-chart .data-state-error");
  await tab(page, 6);
  await page.waitForSelector("#funding-table-container .data-state-error");
  const t = await dataText(page);
  check("no dollar amounts in any data slot", !/\$\d/.test(t), (t.match(/.{0,30}\$\d.{0,30}/) || [""])[0]);
  check("no percentages in any data slot", !/\d%/.test(t), (t.match(/.{0,30}\d%.{0,30}/) || [""])[0]);
  check("ribbon shows dashes", (await text(page, "#ribbon-mcap")) === "—");
  await shot(page, `x-${mode}`);
  check("no page errors", errors.length === 0, errors.join(" | "));
  await context.close();
}

async function scenarioNoHost(browser) {
  console.log("scenario: nohost");
  const { page, context, errors } = await openPage(browser, "nohost");
  await page.waitForSelector("#momentum-tbody .data-state-error");
  check("tells the user to open it in Anna", (await text(page, "#momentum-tbody")).includes("Not running inside Anna"));
  check("header says no host", (await text(page, "#host-label")) === "No Anna host");
  check("no page errors", errors.length === 0, errors.join(" | "));
  await context.close();
}

async function scenarioNoLlm(browser) {
  console.log("scenario: nollm");
  const { page, context, errors } = await openPage(browser, "nollm");
  await page.waitForSelector("#momentum-tbody tr[data-symbol]");
  await tab(page, 8);
  await page.click("#btn-run-ai-copilot");
  await page.waitForFunction(() => document.getElementById("ai-terminal-response-body").innerText.includes("isn't available"));
  check("no canned AI text without a model", !(await text(page, "#ai-terminal-response-body")).includes("###"));
  check("badge says unavailable", (await text(page, "#ai-source-badge")) === "AI unavailable");
  check("screens still work without AI", (await page.locator("#momentum-tbody tr[data-symbol]").count()) > 0);
  check("no page errors", errors.length === 0, errors.join(" | "));
  await context.close();
}

async function scenarioWrapped(browser) {
  console.log("scenario: wrapped");
  const { page, context, errors } = await openPage(browser, "wrapped");
  await page.waitForSelector("#momentum-tbody tr[data-symbol]");
  check("MCP-wrapped results are unwrapped", (await page.locator("#momentum-tbody tr[data-symbol]").count()) >= 10);
  check("no page errors", errors.length === 0, errors.join(" | "));
  await context.close();
}

const server = await startServer();
const browser = await chromium.launch();
try {
  await scenarioOk(browser);
  await scenarioFail(browser, "fail");
  await scenarioFail(browser, "reject");
  await scenarioNoHost(browser);
  await scenarioNoLlm(browser);
  await scenarioWrapped(browser);
} catch (err) {
  failures++;
  console.log("  FAIL uncaught:", err.message);
} finally {
  await browser.close();
  server.kill();
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
