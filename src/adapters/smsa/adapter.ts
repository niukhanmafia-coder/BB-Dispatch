/**
 * SMSA Express tracking adapter (read-only).
 *
 * STATUS: endpoint UNVERIFIED. No official SMSA document was available during the build.
 * Paths, the `apikey` header and field names below follow two independent open-source
 * integrations of the SMSA eCom REST API (see docs/CONNECTORS.md):
 *   GET  {base}/api/track/single/{awb}
 *   POST {base}/api/track/bulk/        body: ["AWB1","AWB2"]
 *   GET  {base}/api/track/statuslookup (scan-code catalogue)
 * Scans carry ScanDateTime as LOCAL time with the zone in ScanTimeZone.
 * The pickup/acceptance scan code is not publicly documented: every code must be mapped
 * and verified by an admin (Settings → Status mappings) before it can establish handover.
 * No shipment creation or cancellation endpoints are implemented.
 */
import { z } from "zod";
import { parseSourceTimestamp } from "@/domain/time";
import { budgetedHttpOptions, httpJson, SourceHttpError, SyncBudgetError, type FetchLike } from "../http";
import type { CallOptions, CarrierSource, ConnectionCheck, NormalizedShipment, TrackResult } from "../types";
import { describeJson, unwrapList } from "../describe";

export const smsaScan = z.object({
  ScanType: z.string().nullable().optional(),
  ScanDescription: z.string().nullable().optional(),
  ScanDateTime: z.string(),
  ScanTimeZone: z.string().nullable().optional(),
  City: z.string().nullable().optional(),
  ReferenceID: z.string().nullable().optional(),
});

export const smsaShipment = z.object({
  AWB: z.string(),
  Reference: z.string().nullable().optional(),
  Pieces: z.number().int().nullable().optional(),
  DesinationCountry: z.string().nullable().optional(), // sic — spelled this way by the API
  DestinationCountry: z.string().nullable().optional(),
  Scans: z.array(smsaScan).default([]),
});
export type SmsaShipment = z.infer<typeof smsaShipment>;

export interface SmsaConfig {
  connectionId: string;
  carrierAccountId: string;
  baseUrl: string;
  apiKey: string;
  endpointVerified: boolean;
  defaultTimezone: string;
  batchSize?: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

/** Blank ScanType ("Shipment Is Not Received Yet From Shipper") is stored as this code. */
export const SMSA_BLANK_CODE = "BLANK";

export function normalizeSmsaShipment(s: SmsaShipment, defaultTz: string): NormalizedShipment {
  const events = s.Scans.map((scan) => {
    const parsed = parseSourceTimestamp(scan.ScanDateTime, scan.ScanTimeZone, defaultTz);
    const code = (scan.ScanType ?? "").trim() || SMSA_BLANK_CODE;
    return {
      awb: s.AWB,
      pieceId: "",
      rawCode: code,
      rawDescription: scan.ScanDescription ?? null,
      occurredAt: parsed.at,
      sourceTimezone: scan.ScanTimeZone ?? null,
      sourceLocalTime: scan.ScanDateTime,
      tzAssumed: parsed.tzAssumed,
      location: scan.City ?? null,
      sourceEventId: null,
    };
  });
  const firstAt = events.length ? new Date(Math.min(...events.map((e) => e.occurredAt.getTime()))) : null;
  return {
    awb: s.AWB,
    pieceId: "",
    parentAwb: null,
    reference: s.Reference ?? null,
    pieceCount: s.Pieces ?? null,
    bookedAt: firstAt,
    destinationCountry: (s.DesinationCountry ?? s.DestinationCountry ?? null)?.toUpperCase() ?? null,
    declaredValue: null,
    declaredCurrency: null,
    events,
  };
}

export class SmsaSource implements CarrierSource {
  readonly carrier = "smsa" as const;
  readonly mode = "live" as const;
  readonly capabilities = { trackByAwb: true, listByDate: false, trackByReference: true };
  retries = 0;

  constructor(private readonly cfg: SmsaConfig) {}
  get connectionId() {
    return this.cfg.connectionId;
  }
  get carrierAccountId() {
    return this.cfg.carrierAccountId;
  }

  private headers() {
    return { apikey: this.cfg.apiKey };
  }

  async checkConnection(opts: CallOptions = {}): Promise<ConnectionCheck> {
    const notes = [
      "SMSA tracking only: no account-level shipment list endpoint is known, so AWBs are discovered from Shopify tracking numbers, packing manifests and the ledger.",
      "Master/piece AWB tracking granularity is unconfirmed.",
    ];
    if (!this.cfg.endpointVerified) notes.unshift("Endpoint not verified against an official SMSA document.");
    try {
      const limits = budgetedHttpOptions(opts.deadline);
      const res = await httpJson<unknown>({
        url: `${this.cfg.baseUrl}/api/track/statuslookup`,
        headers: this.headers(),
        fetchImpl: this.cfg.fetchImpl,
        sleep: this.cfg.sleep,
        ...limits,
        maxRetries: Math.min(2, limits.maxRetries ?? 2),
      });
      // SMSA accepted the key (HTTP 2xx with JSON). The status-code list is only a catalogue:
      // an unrecognised format is noted (structure only, no values) but does not block tracking.
      const list = unwrapList(res.data);
      if (!list) notes.unshift(`Status code list not recognised. SMSA sent: ${describeJson(res.data)}.`);
      return {
        ok: true,
        status: "coverage_incomplete",
        identity: { baseUrl: this.cfg.baseUrl, statusCodes: list ? list.length : 0 },
        coverageNotes: notes,
        endpointVerified: this.cfg.endpointVerified,
      };
    } catch (e) {
      // Out of time is not a failed check: the run stops and the next one continues.
      if (e instanceof SyncBudgetError) throw e;
      const msg = e instanceof SourceHttpError && e.status === 401 ? "Unauthorized — check the API key and that it belongs to this environment (sandbox vs production)" : e instanceof Error ? e.message : String(e);
      return { ok: false, status: "error", coverageNotes: notes, endpointVerified: this.cfg.endpointVerified, error: msg };
    }
  }

  async fetchStatusCatalogue(): Promise<{ code: string; description: string }[]> {
    const res = await httpJson<unknown>({ url: `${this.cfg.baseUrl}/api/track/statuslookup`, headers: this.headers(), fetchImpl: this.cfg.fetchImpl, sleep: this.cfg.sleep });
    const list = z.array(z.object({ Code: z.string(), ScanDescEN: z.string().nullable().optional() })).parse(unwrapList(res.data) ?? res.data);
    return list.map((c) => ({ code: c.Code, description: c.ScanDescEN ?? "" }));
  }

  async trackAwbs(awbs: string[], opts: { deadline?: number } = {}): Promise<TrackResult> {
    const out: TrackResult = { shipments: [], notFound: [], errors: [] };
    const size = this.cfg.batchSize ?? 50;
    for (let i = 0; i < awbs.length; i += size) {
      const batch = awbs.slice(i, i + size);
      let limits: ReturnType<typeof budgetedHttpOptions>;
      try {
        limits = budgetedHttpOptions(opts.deadline);
      } catch (e) {
        // Out of time: return what was read; the caller leaves the rest for the next run.
        if (i === 0) throw e;
        return out;
      }
      try {
        const res = await httpJson<unknown>({
          url: `${this.cfg.baseUrl}/api/track/bulk/`,
          method: "POST",
          headers: this.headers(),
          body: batch,
          fetchImpl: this.cfg.fetchImpl,
          sleep: this.cfg.sleep,
          ...limits,
          onRetry: () => {
            this.retries++;
          },
        });
        const list = unwrapList(res.data);
        if (!list) {
          const what = `Bulk tracking reply was not a list. SMSA sent: ${describeJson(res.data)}`;
          for (const a of batch) out.errors.push({ awb: a, error: what, transient: true });
          continue;
        }
        const arr = { data: list };
        const seen = new Set<string>();
        for (const item of arr.data) {
          const p = smsaShipment.safeParse(item);
          if (!p.success) {
            const awb = (item as { AWB?: unknown })?.AWB;
            // Recorded once, as an error — never also as "not returned by the carrier".
            if (typeof awb === "string") seen.add(awb);
            const issue = p.error.issues[0];
            out.errors.push({ awb: typeof awb === "string" ? awb : "?", error: `Schema: ${issue?.path.join(".") || "item"} ${issue?.message ?? ""}. SMSA sent: ${describeJson(item)}` });
            continue;
          }
          seen.add(p.data.AWB);
          out.shipments.push(normalizeSmsaShipment(p.data, this.cfg.defaultTimezone));
        }
        for (const a of batch) if (!seen.has(a)) out.notFound.push(a);
      } catch (e) {
        // Out of time mid-call: return what was read; the rest waits for the next run.
        if (e instanceof SyncBudgetError) {
          if (i === 0) throw e;
          return out;
        }
        // A failed call is NOT evidence of anything: record the error, keep prior state.
        for (const a of batch) out.errors.push({ awb: a, error: e instanceof Error ? e.message : String(e), transient: true });
      }
    }
    return out;
  }
}
