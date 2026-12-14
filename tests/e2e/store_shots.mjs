// Regenerates the store screenshots in assets/ from the real bundle and executa,
// using the recorded market snapshot in tests/fixtures (see tests/fixtures/SOURCE.md).
//   NODE_PATH=$(npm root -g) node tests/e2e/store_shots.mjs
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium, devices } = require("playwright");
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(HERE, "..", "..", "assets");
const PORT = 8793;

const server = spawn("python3", [path.join(HERE, "server.py"), String(PORT)], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise((resolve) => server.stdout.once("data", resolve));
const url = `http://127.0.0.1:${PORT}/index.html?mode=ok`;
const browser = await chromium.launch();

async function open(contextOptions) {
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();
  await page.route(/fonts\.(googleapis|gstatic)/, (r) => r.abort());
  await page.goto(url);
  await page.locator("#momentum-tbody tr[data-symbol]").first().waitFor();
  return { context, page };
}

try {
  // 1. Momentum screener with a coin selected.
  let { context, page } = await open({ viewport: { width: 1280, height: 800 } });
  await page.locator("#momentum-tbody tr[data-symbol='BTC']").click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(ASSETS, "screenshot_1.png") });

  // 2. Asset diagnostic: chart, realised risk, order-book impact.
  await page.locator(".nav-tab").nth(3).click();
  await page.locator(".timeframe-btn[data-tf='1Y']").click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(ASSETS, "screenshot_2.png") });

  // 3. Stat-arb pair test and scan (extra screenshot for the listing).
  await page.locator(".nav-tab").nth(6).click();
  await page.locator(".pairs-scan-table tbody tr").first().waitFor();
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(ASSETS, "screenshot_3.png") });
  await context.close();

  // 4. Mobile.
  ({ context, page } = await open({ ...devices["iPhone 13"], viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 }));
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(ASSETS, "screenshot_mobile.png") });
  await context.close();
  console.log("Wrote screenshot_1, screenshot_2, screenshot_3 and screenshot_mobile to", ASSETS);
} finally {
  await browser.close();
  server.kill();
}
