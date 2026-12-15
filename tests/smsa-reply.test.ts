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
    expect(d).toContain('message: "Invalid AWB"');
    for (const v of [AWB, "Jane Doe", "+971500000000"]) expect(d).not.toContain(v);
    expect(describeJson([{ Code: "DL" }])).toBe("JSON list of 1 item(s) with fields Code");
    expect(describeJson(null)).toBe("an empty reply");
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
    expect(noList.errors[0].error).toBe('Bulk tracking reply was not a list. SMSA sent: JSON object with keys success, message; message: "Unauthorized access"');

    const otherFields = await source(() => json([{ awbNo: AWB, trackingInfo: [{ status: "x" }], receiverName: "Jane Doe" }])).trackAwbs([AWB]);
    expect(otherFields.errors).toHaveLength(1);
    expect(otherFields.errors[0].error).toMatch(/^Schema: AWB .*SMSA sent: JSON object with keys awbNo, trackingInfo, receiverName; lists under trackingInfo \(1 items, fields status\)$/);
    expect(otherFields.errors[0].error).not.toContain(AWB);
    expect(otherFields.errors[0].error).not.toContain("Jane Doe");
  });
});
