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
  await shot(page, "/", "01-board", { full: true });
  await shot(page, "/funnel", "02-funnel");
  await shot(page, "/preorders", "03-preorders", { full: true });
  await shot(page, "/awb-check", "04-awb-check", { full: true });
  // Order detail: the first order card linked from the board
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  const href = await page.locator("a[href^='/orders/']").first().getAttribute("href");
  if (href) await page.goto(`${BASE}${href}`, { waitUntil: "networkidle" });
  await page.screenshot({ path: `${OUT}/05-order-detail.png`, fullPage: true });
  console.log("saved 05-order-detail.png");
  await shot(page, "/chat", "06-chat");
  await shot(page, "/pod", "07-pod");
  await shot(page, "/settings", "08-settings", { full: true });

  const phone = await browser.newContext({ ...devices["iPhone 14"] });
  const m = await phone.newPage();
  await login(m, "warehouse.me@demo.local");
  await shot(m, "/", "09-mobile-board", { full: true });
  await shot(m, "/preorders", "10-mobile-preorders", { full: true });
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
