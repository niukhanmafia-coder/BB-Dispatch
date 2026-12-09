import { NextResponse } from "next/server";

/** Liveness: the process is up. No database or secrets touched. */
export function GET() {
  return NextResponse.json({ status: "ok" }, { headers: { "cache-control": "no-store" } });
}
