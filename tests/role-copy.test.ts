/** Role wording (docs/ROLES_AND_TRACKING.md §A.5): the old role names are gone from the app. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
  });
}

describe("role wording", () => {
  it("no old role names in src/", () => {
    const hits = files("src").flatMap((f) =>
      readFileSync(f, "utf8")
        .split("\n")
        .map((line, i) => ({ f, i: i + 1, line }))
        .filter((x) => /Logistics Lead|Operations Manager|\(Dispatch\)/.test(x.line)),
    );
    expect(hits.map((h) => `${h.f}:${h.i}`)).toEqual([]);
  });

  it("no 'lead-reviewed' / 'lead approval' wording left in the UI", () => {
    const hits = files("src")
      .filter((f) => f.endsWith(".tsx"))
      .flatMap((f) =>
        readFileSync(f, "utf8")
          .split("\n")
          .map((line, i) => ({ f, i: i + 1, line }))
          .filter((x) => /\blead[- ](reviewed|approval|review)\b/i.test(x.line)),
      );
    expect(hits.map((h) => `${h.f}:${h.i}`)).toEqual([]);
  });
});
