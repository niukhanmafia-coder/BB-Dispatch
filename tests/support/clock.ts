/**
 * Every test file runs on the demo's clock: Date starts at the demo ANCHOR (9 Dec 2026) and
 * moves on in real time. The demo data is fixed to that day, and the 90-day operations window
 * reads the clock (new Date() defaults, the demo loader's actions, PGlite's now()), so without
 * this the suite would start failing on its own as real time passes.
 *
 * A plain offset Date (not vi.useFakeTimers): only "now" moves; Date(...) with arguments,
 * Date.parse / Date.UTC, timers, performance and I/O are untouched. A test that installs its
 * own fake timers still can, and gets this clock back when it restores real timers.
 */
import { ANCHOR } from "./anchor";

const RealDate = globalThis.Date;
const offset = ANCHOR.getTime() - RealDate.now();

function DemoDate(this: unknown, ...args: unknown[]): Date | string {
  if (!new.target) return new RealDate(RealDate.now() + offset).toString();
  return args.length ? new (RealDate as unknown as new (...a: unknown[]) => Date)(...args) : new RealDate(RealDate.now() + offset);
}
DemoDate.prototype = RealDate.prototype;
Object.defineProperties(DemoDate, {
  now: { value: () => RealDate.now() + offset, writable: true, configurable: true },
  parse: { value: RealDate.parse, writable: true, configurable: true },
  UTC: { value: RealDate.UTC, writable: true, configurable: true },
});
globalThis.Date = DemoDate as unknown as DateConstructor;
