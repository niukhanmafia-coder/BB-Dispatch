import { describe, expect, it } from "vitest";
import { describeJson, unwrapList } from "@/adapters/describe";
import { SmsaSource } from "@/adapters/smsa/adapter";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const AWB = "290012345678";
const SECRET_KEY = "smsa-api-key-should-never-appear";

function source(handler: (url: string, init?: RequestInit) => Response) {
  return new SmsaSource({
    connectionId: "smsa-uae",
    carrierAccountId: "smsa-uae",
    baseUrl: "https://smsa.test",
    apiKey: SECRET_KEY,
    endpointVerified: false,
    defaultTimezone: "Asia/Dubai",
    fetchImpl: async (url, init) => handler(url, init),
    sleep: async () => {},
  });
}

describe("describeJson / unwrapList", () => {
  it("describes structure only, never values", () => {
    const d = describeJson({ success: true, message: "Invalid AWB", data: [{ AWB, Consignee: "Jane Doe", Phone: "+971500000000" }] });
    expect(d).toContain("keys success, message, data");
    expect(d).toContain("data (1 items, fields AWB, Consignee, Phone)");
    expect(d).toContain("message says an AWB is not valid");
    for (const v of [AWB, "Jane Doe", "+971500000000"]) expect(d).not.toContain(v);
    expect(describeJson([{ Code: "DL" }])).toBe("JSON list of 1 item(s) with fields Code");
    expect(describeJson(null)).toBe("an empty reply");
    // A value used as a key (an AWB, a phone number) is not a field name: left out.
    expect(describeJson({ errors: { [AWB]: ["invalid"], awb: ["x"] } })).toBe("JSON object with keys errors; objects errors {awb}");
    expect(describeJson("some text")).toBe("a JSON text of 9 characters");
  });

  it("finds a list in common wrappers, only when unambiguous", () => {
    expect(unwrapList([1])).toEqual([1]);
    expect(unwrapList({ data: [1, 2] })).toEqual([1, 2]);
    expect(unwrapList({ Result: [3] })).toEqual([3]);
    expect(unwrapList({ success: true, whatever: [4] })).toEqual([4]);
    expect(unwrapList({ a: [1], b: [2] })).toBeNull();
    expect(unwrapList({ message: "x" })).toBeNull();
    expect(unwrapList("x")).toBeNull();
    // JSON encoded twice: a JSON text holding the list.
    expect(unwrapList(JSON.stringify([{ Code: "DL" }]))).toEqual([{ Code: "DL" }]);
    expect(describeJson(JSON.stringify({ data: [1] }))).toBe("a JSON text that itself holds JSON object with keys data; lists under data (1 items)");
  });
});

describe("SMSA adapter with replies in other formats", () => {
  it("a 200 JSON status lookup that is not a list does not block tracking; the format is noted without values", async () => {
    const src = source(() => json({ success: true, message: "OK", info: { version: "2" } }));
    const check = await src.checkConnection();
    expect(check.ok).toBe(true);
    expect(check.coverageNotes?.[0]).toMatch(/^Status code list not recognised\. SMSA sent: JSON object with keys success, message, info/);
    expect(JSON.stringify(check)).not.toContain(SECRET_KEY);
  });

  it("reads replies encoded twice (a JSON text holding the JSON)", async () => {
    const src = source((url) =>
      url.endsWith("/api/track/statuslookup")
        ? json(JSON.stringify([{ Code: "DL", ScanDescEN: "Delivered" }]))
        : json(JSON.stringify([{ AWB, Scans: [{ ScanType: "DL", ScanDescription: "Delivered", ScanDateTime: "2026-12-01T10:00:00", ScanTimeZone: "+04:00", City: "Dubai" }] }])),
    );
    const check = await src.checkConnection();
    expect(check.identity).toMatchObject({ statusCodes: 1 });
    expect(check.coverageNotes?.some((n) => n.startsWith("Status code list not recognised"))).toBe(false);
    expect(await src.fetchStatusCatalogue()).toEqual([{ code: "DL", description: "Delivered" }]);
    const r = await src.trackAwbs([AWB]);
    expect(r.errors).toEqual([]);
    expect(r.shipments).toHaveLength(1);
  });

  it("reads a status lookup and a bulk reply wrapped in {data: [...]}", async () => {
    const src = source((url) =>
      url.endsWith("/api/track/statuslookup")
        ? json({ data: [{ Code: "DL", ScanDescEN: "Delivered" }] })
        : json({ data: [{ AWB, Scans: [{ ScanType: "DL", ScanDescription: "Delivered", ScanDateTime: "2026-12-01T10:00:00", ScanTimeZone: "+04:00", City: "Dubai" }] }] }),
    );
    expect((await src.checkConnection()).identity).toMatchObject({ statusCodes: 1 });
    expect(await src.fetchStatusCatalogue()).toEqual([{ code: "DL", description: "Delivered" }]);
    const r = await src.trackAwbs([AWB]);
    expect(r.errors).toEqual([]);
    expect(r.shipments).toHaveLength(1);
    expect(r.shipments[0].events[0]).toMatchObject({ rawCode: "DL", location: "Dubai" });
  });

  it("says what SMSA sent when a bulk reply has no list, or an item has other fields — without values", async () => {
    const noList = await source(() => json({ success: false, message: "Unauthorized access" })).trackAwbs([AWB]);
    expect(noList.errors[0].error).toBe("Bulk tracking reply was not a list. SMSA sent: JSON object with keys success, message; message says the API key was refused");

    const otherFields = await source(() => json([{ awbNo: AWB, trackingInfo: [{ status: "x" }], receiverName: "Jane Doe" }])).trackAwbs([AWB]);
    expect(otherFields.errors).toHaveLength(1);
    expect(otherFields.errors[0].error).toMatch(/^Schema: AWB .*SMSA sent: JSON object with keys awbNo, trackingInfo, receiverName; lists under trackingInfo \(1 items, fields status\)$/);
    expect(otherFields.errors[0].error).not.toContain(AWB);
    expect(otherFields.errors[0].error).not.toContain("Jane Doe");
  });
});

describe("SMSA bulk tracking batch size and HTTP 400", () => {
  const awbList = (n: number, base = 290000000000) => Array.from({ length: n }, (_, i) => String(base + i));
  const shipment = (a: string) => ({ AWB: a, Scans: [{ ScanType: "DL", ScanDescription: "Delivered", ScanDateTime: "2026-12-10T10:00:00", ScanTimeZone: "+04:00" }] });

  /** A fake SMSA that refuses bulk calls over `limit` AWBs, or holding a refused AWB, with HTTP 400. */
  function smsa(limit: number, refused: string[] = []) {
    const calls: number[] = [];
    const src = source((url, init) => {
      if (!url.endsWith("/api/track/bulk/")) return json([]);
      const body = JSON.parse(String(init?.body)) as string[];
      calls.push(body.length);
      if (body.length > limit) return json({ Message: `Maximum ${limit} AWBs per request` }, 400);
      const bad = body.find((a) => refused.includes(a));
      if (bad) return json({ Message: `AWB ${bad} is not valid` }, 400);
      return json(body.map(shipment));
    });
    return { src, calls };
  }

  it("asks SMSA in batches of 25, which SMSA accepts", async () => {
    const { src, calls } = smsa(30);
    const out = await src.trackAwbs(awbList(60));
    expect(calls).toEqual([25, 25, 10]);
    expect(out.shipments).toHaveLength(60);
    expect(out.errors).toEqual([]);
  });

  it("splits a batch SMSA refuses for size and keeps the smaller size for the rest", async () => {
    const { src, calls } = smsa(12);
    const out = await src.trackAwbs(awbList(50));
    expect(out.shipments).toHaveLength(50);
    expect(out.errors).toEqual([]);
    // 25 and 13 are refused; from then on every call fits SMSA's limit.
    expect(calls.slice(0, 2)).toEqual([25, 13]);
    expect(calls.slice(2).every((n) => n <= 12)).toBe(true);
    expect(calls.length).toBeLessThan(12);
  });

  it("a single AWB SMSA refuses is recorded against that AWB only, the rest are read", async () => {
    const all = awbList(25);
    const { src } = smsa(30, [all[7]]);
    const out = await src.trackAwbs(all);
    expect(out.shipments).toHaveLength(24);
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0].awb).toBe(all[7]);
    expect(out.errors[0].transient).toBeFalsy();
    expect(out.errors[0].error).toBe("SMSA refused this AWB (HTTP 400). SMSA sent: JSON object with keys Message; Message says an AWB is not valid");
    // Neither the AWB nor the key leaks into the message.
    expect(out.errors[0].error).not.toContain(all[7]);
    expect(JSON.stringify(out.errors)).not.toContain(SECRET_KEY);
  });

  it("other failed calls stay 'ask again' errors and carry SMSA's reason", async () => {
    const src = source(() => new Response("<html><body>Forbidden for 290012345678</body></html>", { status: 403 }));
    const out = await src.trackAwbs([AWB]);
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0].transient).toBe(true);
    expect(out.errors[0].error).toBe("HTTP 403. SMSA said the API key was refused");
  });

  it("when SMSA refuses every call, even for one AWB, it is a failed call (asked again), in a few calls", async () => {
    const calls: number[] = [];
    const src = source((url, init) => {
      calls.push((JSON.parse(String(init?.body)) as string[]).length);
      return json({ title: "One or more validation errors occurred.", status: 400 }, 400);
    });
    const all = awbList(60);
    const out = await src.trackAwbs(all);
    // Split down, then three AWBs refused one by one with no call working: SMSA refuses the request.
    expect(calls).toEqual([25, 13, 7, 4, 2, 1, 1, 2, 1]);
    expect(out.shipments).toEqual([]);
    expect(out.errors.map((e) => e.awb).sort()).toEqual([...all].sort());
    expect(out.errors.every((e) => e.transient)).toBe(true);
    expect(out.errors[0].error).toBe("HTTP 400: SMSA refused every tracking call, even for one AWB. SMSA sent: JSON object with keys title, status; title says the request format is not accepted");
    // The rest of the run makes no more calls, and the batch size is not lowered.
    const again = await src.trackAwbs(awbList(40, 310000000000));
    expect(calls).toHaveLength(9);
    expect(again.errors).toHaveLength(40);
    expect(again.errors.every((e) => e.transient)).toBe(true);
    expect(src.bulkBatchSize).toBe(25);
  });

  it("an AWB SMSA refuses, asked first in the run, is blamed on itself — not on the request", async () => {
    const all = awbList(25);
    const { src, calls } = smsa(30, [all[0]]);
    const out = await src.trackAwbs(all);
    expect(out.shipments).toHaveLength(24);
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0].awb).toBe(all[0]);
    expect(out.errors[0].transient).toBeFalsy();
    expect(calls).toEqual([25, 13, 7, 4, 2, 1, 1, 2, 3, 6, 12]);
    // The splits were about the AWB, not the batch size: the next batches are full size.
    expect(src.bulkBatchSize).toBe(25);
  });

  it("with a control AWB: a lone refused AWB is settled at once, even when nothing else is due", async () => {
    const control = "299999999999";
    const { src, calls } = smsa(30, [AWB]);
    const out = await src.trackAwbs([AWB], { controlAwb: control });
    expect(calls).toEqual([1, 1]);
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0]).toMatchObject({ awb: AWB });
    expect(out.errors[0].transient).toBeFalsy();
    // Without a control AWB it cannot be settled: asked again next time.
    const { src: src2 } = smsa(30, [AWB]);
    const out2 = await src2.trackAwbs([AWB]);
    expect(out2.errors[0].transient).toBe(true);
  });

  it("with a control AWB: three refused AWBs asked first do not stop the others", async () => {
    const all = awbList(25);
    const { src } = smsa(30, all.slice(0, 3));
    const out = await src.trackAwbs(all, { controlAwb: "299999999999" });
    expect(out.shipments).toHaveLength(22);
    expect(out.errors.map((e) => e.awb)).toEqual(all.slice(0, 3));
    expect(out.errors.every((e) => !e.transient)).toBe(true);
  });

  it("with a control AWB: an outage is found after one control call, then no more calls", async () => {
    const calls: number[] = [];
    const src = source((url, init) => {
      calls.push((JSON.parse(String(init?.body)) as string[]).length);
      return json({ Message: "Bad request" }, 400);
    });
    const out = await src.trackAwbs(awbList(25), { controlAwb: "299999999999" });
    // 25 … 1 (refused), the control (refused: one more refusal), the next AWB (refused): outage.
    expect(calls).toEqual([25, 13, 7, 4, 2, 1, 1, 1]);
    expect(out.errors.every((e) => e.transient)).toBe(true);
    expect(out.errors[0].error).toMatch(/^HTTP 400: SMSA refused every tracking call/);
  });

  it("a refused control AWB alone is not taken for an outage: the next AWB that works settles it", async () => {
    const all = awbList(6);
    const control = "299999999999";
    const { src } = smsa(30, [all[0], control]);
    const out = await src.trackAwbs(all, { controlAwb: control });
    expect(out.shipments).toHaveLength(5);
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0]).toMatchObject({ awb: all[0] });
    expect(out.errors[0].transient).toBeFalsy();
  });

  it("a lower batch size SMSA shows is kept for the next calls", async () => {
    const { src, calls } = smsa(12);
    await src.trackAwbs(awbList(25));
    expect(src.bulkBatchSize).toBeLessThanOrEqual(12);
    calls.length = 0;
    await src.trackAwbs(awbList(25, 320000000000));
    expect(calls.every((n) => n <= 12)).toBe(true);
  });

  it("after SMSA refuses AWB after AWB, the rest are a failed call, not refused parcels", async () => {
    const all = awbList(25);
    const { src } = smsa(30, all.slice(0, 20));
    await src.trackAwbs(awbList(3, 300000000000)); // a call that works
    const out = await src.trackAwbs(all);
    const alone = out.errors.filter((e) => !e.transient);
    expect(alone).toHaveLength(5);
    expect(out.errors.filter((e) => e.transient).length).toBe(20);
    expect(out.errors.find((e) => e.transient)!.error).toMatch(/^HTTP 400: SMSA refused AWB after AWB\./);
    expect(new Set(out.errors.map((e) => e.awb)).size).toBe(25);
  });

  it("never passes on SMSA's error text: names, phone numbers, emails or the API key", async () => {
    const leaky = [
      JSON.stringify({ Message: `AWB ${AWB} belongs to Jane Doe, +971 50 123 4567, jane.doe@example.com, key ${SECRET_KEY}` }),
      `Invalid request for consignee Jane Doe 050-123-4567 jane@example.com, Villa 12 Al Wasl Rd, apikey=${SECRET_KEY}`,
      JSON.stringify(`Consignee Jane Doe phone +966 55 123 4567 ${SECRET_KEY}`),
      `<html><body>Error for customer Jane Doe (+971 50 123 4567) ${SECRET_KEY}</body></html>`,
    ];
    for (const body of leaky) {
      for (const status of [400, 401, 500]) {
        const src = source(() => new Response(body, { status }));
        const out = await src.trackAwbs([AWB]);
        const text = out.errors.map((e) => e.error).join(" | ");
        for (const v of ["Jane", "Doe", "123 4567", "123-4567", "example.com", "Villa", "Wasl", SECRET_KEY, AWB.slice(2)]) expect(text, `${status} ${body}`).not.toContain(v);
      }
    }
  });
});
