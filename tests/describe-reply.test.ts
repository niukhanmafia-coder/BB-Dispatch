import { describe, expect, it } from "vitest";
import { describeReply } from "../src/services/credential-check";

const r = (body: string, type = "application/json") => new Response(body, { status: 200, headers: { "content-type": type } });

describe("describeReply (SMSA credential check)", () => {
  it("describes a bare list", async () => {
    expect(await describeReply(r('[{"Code":"A","ScanDescEN":"x"}]'))).toBe("JSON list of 1 item(s) with fields Code, ScanDescEN");
  });
  it("describes an object wrapper with a message, without other values", async () => {
    const d = await describeReply(r('{"success":false,"message":"Invalid ApiKey","data":[1,2],"token":"s3cr3t"}'));
    expect(d).toContain("keys success, message, data, token");
    expect(d).toContain("lists under data (2 items)");
    expect(d).toContain("message says the API key was refused");
    expect(d).not.toContain("Invalid ApiKey");
    expect(d).not.toContain("s3cr3t");
  });
  it("spots an HTML page", async () => {
    expect(await describeReply(r("<!DOCTYPE html><html><head><title>SMSA Portal</title></head></html>", "text/html"))).toBe('text/html, an HTML page titled "SMSA Portal" (not an API response)');
  });
  it("handles empty and plain text", async () => {
    expect(await describeReply(r("", "text/plain"))).toBe("text/plain, empty body");
    expect(await describeReply(r("hello", "text/plain"))).toBe("text/plain, plain text of 5 characters (not JSON)");
  });
});
