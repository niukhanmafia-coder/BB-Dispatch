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
import { classifyMessage, describeJson, unwrapList } from "../describe";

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
        // Before tracking, the catalogue is only a key check: one short try, so it never eats the run.
        ...(opts.forTracking ? { maxRetries: 0, timeoutMs: Math.min(8_000, limits.timeoutMs ?? 8_000) } : { maxRetries: Math.min(2, limits.maxRetries ?? 2) }),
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
      // Before tracking, only a refused key (401/403) stops the run. A status-list call that
      // failed otherwise (5xx, timeout, network, odd reply) must not block tracking: the bulk
      // tracking call is the real test, and its own failures are reported per AWB.
      const refused = e instanceof SourceHttpError && (e.status === 401 || e.status === 403);
      if (opts.forTracking && !refused) {
        notes.unshift(`Status code list could not be read (${msg.slice(0, 160)}); tracking was tried anyway.`);
        return { ok: true, status: "coverage_incomplete", identity: { baseUrl: this.cfg.baseUrl, statusCodes: 0 }, coverageNotes: notes, endpointVerified: this.cfg.endpointVerified };
      }
      return { ok: false, status: "error", coverageNotes: notes, endpointVerified: this.cfg.endpointVerified, error: msg };
    }
  }

  async fetchStatusCatalogue(): Promise<{ code: string; description: string }[]> {
    const res = await httpJson<unknown>({ url: `${this.cfg.baseUrl}/api/track/statuslookup`, headers: this.headers(), fetchImpl: this.cfg.fetchImpl, sleep: this.cfg.sleep });
    // Tolerant: entries without a code are skipped instead of failing the whole list.
    const entry = z.object({ Code: z.string(), ScanDescEN: z.string().nullable().optional() });
    const list = unwrapList(res.data) ?? (Array.isArray(res.data) ? res.data : []);
    return list.flatMap((x) => {
      const c = entry.safeParse(x);
      return c.success ? [{ code: c.data.Code, description: c.data.ScanDescEN ?? "" }] : [];
    });
  }

  /** A lower batch size SMSA showed in this run (it refused a larger batch, then took a smaller one). */
  private learnedBatchSize?: number;
  /** A bulk tracking call has worked in this run: a 400 for one AWB is then about that AWB. */
  private bulkCallWorked = false;
  /** SMSA refused an AWB on its own: the 400s were (at least partly) about AWBs, not batch size. */
  private refusedAnAwb = false;
  /** SMSA refused every call in this run, even for single AWBs: the reason, and no more calls. */
  private outage?: string;
  /** What SMSA did with the control AWB (asked at most once a run). */
  private control?: "answered" | "refused";

  get bulkBatchSize(): number {
    return this.learnedBatchSize ?? this.defaultBatchSize();
  }

  private defaultBatchSize(): number {
    return Math.max(1, this.cfg.batchSize ?? SMSA_BULK_BATCH);
  }

  async trackAwbs(awbs: string[], opts: { deadline?: number; controlAwb?: string } = {}): Promise<TrackResult> {
    const out: TrackResult = { shipments: [], notFound: [], errors: [] };
    if (this.outage) {
      // SMSA already refused every call in this run, even for one AWB: these stay due.
      for (const a of awbs) out.errors.push({ awb: a, error: this.outage, transient: true });
      return out;
    }
    // SMSA answers HTTP 400 to bulk calls over its batch limit (a batch of 30 was accepted, 50
    // was not) and, it seems, to a batch holding an AWB it refuses. A 400 batch is split in half
    // and asked again, so neither can hold back the rest.
    let size = this.bulkBatchSize;
    const split: string[][] = [];
    let next = 0;
    let first = true;
    let refusedAlone = 0;
    // AWBs SMSA refused on their own before any call worked: about the AWB, or is the request
    // itself refused? Settled by the next call that works (or SMSA_OUTAGE_SINGLES refusals).
    const undecided: { awb: string; why: string }[] = [];
    const notAsked = () => [...split.flat(), ...awbs.slice(next)];
    const refuse = (awb: string, why: string) => {
      refusedAlone++;
      this.refusedAnAwb = true;
      // The splits were about this AWB, not the batch size: back to the normal size.
      this.learnedBatchSize = undefined;
      size = this.defaultBatchSize();
      out.errors.push({ awb, error: `SMSA refused this AWB (HTTP 400)${why}` });
    };
    const stopHere = (why: string, awbsLeft: string[]) => {
      for (const u of undecided) out.errors.push({ awb: u.awb, error: why, transient: true });
      undecided.length = 0;
      for (const a of awbsLeft) out.errors.push({ awb: a, error: why, transient: true });
    };
    for (;;) {
      const batch = split.shift() ?? (next < awbs.length ? awbs.slice(next, (next += size)) : null);
      if (!batch) break;
      let limits: ReturnType<typeof budgetedHttpOptions>;
      try {
        limits = budgetedHttpOptions(opts.deadline);
      } catch (e) {
        // Out of time: return what was read; the caller leaves the rest for the next run.
        if (first) throw e;
        stopHere("Not settled before this run's time was up; asked again on the next sync", []);
        return out;
      }
      first = false;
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
        this.bulkCallWorked = true;
        // A call worked, so the request is fine: earlier lone refusals were about those AWBs.
        for (const u of undecided.splice(0)) refuse(u.awb, u.why);
        // Only a size SMSA showed, not one forced down by an AWB it refuses.
        if (!this.refusedAnAwb && size < this.defaultBatchSize()) this.learnedBatchSize = size;
        const list = unwrapList(res.data);
        if (!list) {
          const what = `Bulk tracking reply was not a list. SMSA sent: ${describeJson(res.data)}`;
          for (const a of batch) out.errors.push({ awb: a, error: what, transient: true });
          continue;
        }
        const seen = new Set<string>();
        for (const item of list) {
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
          stopHere("Not settled before this run's time was up; asked again on the next sync", []);
          return out;
        }
        if (e instanceof SourceHttpError && e.status === 400) {
          if (batch.length > 1) {
            const half = Math.ceil(batch.length / 2);
            split.unshift(batch.slice(0, half), batch.slice(half));
            // New batches use the smaller size too, but never below a floor: an AWB SMSA
            // refuses must not turn the rest of the run into one call per parcel.
            size = Math.max(SMSA_MIN_BATCH, Math.min(size, half));
            continue;
          }
          if (this.bulkCallWorked) {
            if (refusedAlone >= SMSA_MAX_REFUSED_ALONE) {
              // SMSA refuses AWB after AWB: the request is the problem, not these parcels.
              stopHere(`HTTP 400: SMSA refused AWB after AWB${reasonOf(e)}`, [...batch, ...notAsked()]);
              return out;
            }
            refuse(batch[0], reasonOf(e));
            continue;
          }
          undecided.push({ awb: batch[0], why: reasonOf(e) });
          // Ask once about a parcel SMSA answered recently: answered, the request is fine and the
          // refusal is about this AWB; refused too, SMSA refuses the request.
          const control = opts.controlAwb;
          if (control && !this.control && !awbs.includes(control)) {
            try {
              await httpJson<unknown>({ url: `${this.cfg.baseUrl}/api/track/bulk/`, method: "POST", headers: this.headers(), body: [control], fetchImpl: this.cfg.fetchImpl, sleep: this.cfg.sleep, ...budgetedHttpOptions(opts.deadline) });
              this.control = "answered";
            } catch (c) {
              if (c instanceof SourceHttpError && c.status === 400) this.control = "refused";
              else {
                // No answer about the control AWB (out of time, or the call failed): undecided.
                const why = c instanceof SyncBudgetError ? "Not settled before this run's time was up; asked again on the next sync" : `${c instanceof Error ? c.message : String(c)}${c instanceof SourceHttpError ? reasonOf(c) : ""}`;
                stopHere(why, c instanceof SyncBudgetError ? [] : notAsked());
                return out;
              }
            }
          }
          if (this.control === "answered") {
            this.bulkCallWorked = true;
            for (const u of undecided.splice(0)) refuse(u.awb, u.why);
            continue;
          }
          // A refused control counts as one more lone refusal, not as proof on its own: SMSA may
          // have dropped that AWB too.
          if (undecided.length + (this.control === "refused" ? 1 : 0) >= SMSA_OUTAGE_SINGLES) {
            // Several AWBs refused one by one and no call has worked: the request itself is
            // refused. A failed call, not an answer about these parcels: they stay due, and no
            // more calls are made in this run.
            this.outage = `HTTP 400: SMSA refused every tracking call, even for one AWB${reasonOf(e)}`;
            this.learnedBatchSize = undefined;
            stopHere(this.outage, notAsked());
            return out;
          }
          continue;
        }
        // A failed call is NOT evidence of anything: record the error, keep prior state.
        const msg = e instanceof Error ? e.message : String(e);
        const reason = e instanceof SourceHttpError ? `${msg}${reasonOf(e)}` : msg;
        for (const a of batch) out.errors.push({ awb: a, error: reason, transient: true });
      }
    }
    // Refused alone, and no call worked to tell whether the AWB or the request was refused.
    if (undecided.length) stopHere(`HTTP 400: SMSA refused the call${undecided[0].why}; asked again on the next sync`, []);
    return out;
  }
}

/** SMSA's bulk tracking batch size: SMSA accepted 30 AWBs per call and refused 50 (HTTP 400). */
export const SMSA_BULK_BATCH = 25;
const SMSA_MIN_BATCH = 5;
/** AWBs SMSA may refuse one by one in a call before the request itself is taken to be the problem. */
const SMSA_MAX_REFUSED_ALONE = 5;
/** AWBs refused one by one, with no call working, before SMSA is taken to refuse every call. */
const SMSA_OUTAGE_SINGLES = 3;

/**
 * What SMSA's error reply says, as a fixed phrase or its structure — never its text, which can
 * quote AWBs, customer details or the API key.
 */
function reasonOf(e: SourceHttpError): string {
  const body = e.bodySnippet?.trim();
  if (!body) return "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = body;
  }
  if (parsed !== null && typeof parsed === "object") return `. SMSA sent: ${describeJson(parsed)}`;
  const text = String(parsed);
  const phrase = classifyMessage(text);
  return phrase ? `. SMSA said ${phrase}` : `. SMSA sent a text reply of ${text.length} characters`;
}
