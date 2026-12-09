/**
 * Captures the screens for the handover note from a running demo instance.
 *   npm run demo:reset && npm run build && npm start   (in another shell)
 *   npm run screenshots   → docs/screenshots/*.png
 * Uses the pre-installed Playwright Chromium.
 */
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";

// Playwright is provided by the environment (not a project dependency).
type Page = {
  goto(url: string, o?: object): Promise<unknown>;
  fill(sel: string, v: string): Promise<void>;
  click(sel: string): Promise<void>;
  waitForURL(fn: (u: URL) => boolean): Promise<void>;
  waitForLoadState(s: string): Promise<void>;
  waitForFunction(fn: () => boolean, arg: null, o: object): Promise<unknown>;
  screenshot(o: object): Promise<unknown>;
  locator(sel: string): { first(): { getAttribute(name: string): Promise<string | null> } };
};
const { chromium, devices } = createRequire(import.meta.url)("playwright") as {
  chromium: { launch(): Promise<{ newContext(o: object): Promise<{ newPage(): Promise<Page> }>; close(): Promise<void> }> };
  devices: Record<string, object>;
};

const BASE = process.env.SCREENSHOT_BASE_URL ?? "http://localhost:3000";
const PASSWORD = process.env.DEMO_PASSWORD || "brezza-demo-2026";
const OUT = "docs/screenshots";

async function login(page: Page, email: string) {
  await page.goto(`${BASE}/login`);
  await page.fill("input[name=email]", email);
  await page.fill("input[name=password]", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.startsWith("/login")), page.click("button[type=submit]")]);
}

async function shot(page: Page, path: string, name: string, opts: { full?: boolean } = {}) {
  await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: opts.full ?? false });
  console.log(`saved ${name}.png`);
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
  const page = await desktop.newPage();
  await page.goto(`${BASE}/login`);
  await page.screenshot({ path: `${OUT}/00-login.png` });
  await login(page, "lead@demo.local");
  await shot(page, "/", "01-overview", { full: true });
  await shot(page, "/queue", "02-queue-by-line");
  await shot(page, "/queue?basis=sku", "03-queue-by-sku");
  await shot(page, "/queue?basis=order", "04-queue-by-order");
  // Order detail: an FPA + washer bundle with the split record
  await page.goto(`${BASE}/search?q=1001`, { waitUntil: "networkidle" });
  const href = await page.locator("a[href^='/orders/']").first().getAttribute("href");
  if (href) await page.goto(`${BASE}${href}`, { waitUntil: "networkidle" });
  await page.screenshot({ path: `${OUT}/05-order-detail.png`, fullPage: true });
  console.log("saved 05-order-detail.png");
  await shot(page, "/washers", "06-washers", { full: true });
  await shot(page, "/preorders", "07-preorders");
  await shot(page, "/review", "08-review", { full: true });
  await shot(page, "/sources", "09-sources", { full: true });
  await shot(page, "/weekly", "10-weekly", { full: true });
  await shot(page, "/batches", "11-runs-documents");
  // Alex console with one deterministic answer
  await page.goto(`${BASE}/alex`, { waitUntil: "networkidle" });
  await page.fill("#alex-q", "What is overdue right now and who owns it?");
  await page.click("form:has(#alex-q) button[type=submit]");
  await page.waitForFunction(() => !document.body.innerText.includes("Checking the data…"), null, { timeout: 120000 });
  await page.screenshot({ path: `${OUT}/12-alex.png` });
  console.log("saved 12-alex.png");
  await shot(page, "/admin", "13-admin");

  const phone = await browser.newContext({ ...devices["iPhone 14"] });
  const m = await phone.newPage();
  await login(m, "warehouse.me@demo.local");
  await shot(m, "/", "14-mobile-overview", { full: true });
  await shot(m, "/queue", "15-mobile-queue", { full: true });
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
