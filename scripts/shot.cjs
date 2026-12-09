// Usage: node scripts/shot.cjs <path> <out.png> [--mobile] [--as=email] [--base=http://localhost:3100] [--full]
const { chromium, devices } = require("playwright");
const args = process.argv.slice(2);
const flag = (n, d) => (args.find((a) => a.startsWith(`--${n}=`)) || "").split("=").slice(1).join("=") || d;
const [path, out] = args.filter((a) => !a.startsWith("--"));
const base = flag("base", "http://localhost:3100");
const email = flag("as", "lead@demo.local");
(async () => {
  const b = await chromium.launch();
  const ctx = args.includes("--mobile") ? await b.newContext({ ...devices["iPhone 14"] }) : await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await p.goto(`${base}/login`);
  await p.fill("input[name=email]", email);
  await p.fill("input[name=password]", process.env.DEMO_PASSWORD || "brezza-demo-2026");
  await Promise.all([p.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60000 }), p.click("button[type=submit]")]);
  const r = await p.goto(`${base}${path}`, { waitUntil: "networkidle", timeout: 90000 });
  await p.waitForTimeout(400);
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  await p.screenshot({ path: out, fullPage: args.includes("--full") });
  console.log(JSON.stringify({ status: r && r.status(), overflowPx: overflow, errors: errors.slice(0, 5) }));
  await b.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
