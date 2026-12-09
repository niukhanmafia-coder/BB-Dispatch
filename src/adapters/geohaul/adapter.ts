/**
 * GeoHaul adapter.
 *
 * STATUS: NOT CONNECTED. No public GeoHaul API documentation was found and no endpoint
 * has been verified. Per the build rules we do not guess endpoints or infer pickup from
 * consignment creation. This file defines the contract the live adapter must satisfy
 * once GeoHaul supplies documentation and a sandbox key:
 *   - list authorized consignments updated since a cursor (paginated)
 *   - per consignment: AWB, order reference, piece info, status/event history with
 *     timestamps and zone
 *   - status codes mapped and verified in Settings → Status mappings
 * Until then the live source reports Not connected and the fixture source (demo/tests)
 * implements the same contract.
 */
import { NotConnectedError, type CarrierSource, type ConnectionCheck, type NormalizedShipment, type TrackResult } from "../types";
import { SourceHttpError } from "../http";

export class GeoHaulNotConnectedSource implements CarrierSource {
  readonly carrier = "geohaul" as const;
  readonly mode = "live" as const;
  readonly capabilities = { trackByAwb: false, listByDate: false, trackByReference: false };
  constructor(
    readonly connectionId: string,
    readonly carrierAccountId: string,
  ) {}
  async checkConnection(): Promise<ConnectionCheck> {
    return {
      ok: false,
      status: "not_connected",
      endpointVerified: false,
      coverageNotes: [
        "GeoHaul API documentation not received — endpoints unverified.",
        "Needed: consignment list endpoint, tracking/event history, auth method, status code list, history window.",
      ],
      error: "Not connected",
    };
  }
  async trackAwbs(): Promise<TrackResult> {
    throw new NotConnectedError("GeoHaul adapter is not connected: endpoints unverified");
  }
}

/** Contract-conformant fixture source used by the demo and tests. */
export class FixtureCarrierSource implements CarrierSource {
  readonly mode = "demo" as const;
  readonly capabilities: CarrierSource["capabilities"];
  calls = 0;
  constructor(
    readonly connectionId: string,
    readonly carrierAccountId: string,
    readonly carrier: "smsa" | "geohaul",
    private readonly shipments: NormalizedShipment[],
    public failMode: "unavailable" | null = null,
  ) {
    this.capabilities = { trackByAwb: true, listByDate: carrier === "geohaul", trackByReference: false };
  }
  async checkConnection(): Promise<ConnectionCheck> {
    return {
      ok: true,
      status: "coverage_incomplete",
      endpointVerified: false,
      identity: { account: `${this.carrierAccountId} (demo)` },
      coverageNotes: [
        "Demo fixture data — no live carrier connection",
        this.carrier === "geohaul" ? "GeoHaul status mappings are placeholders until GeoHaul documents its codes" : "SMSA pickup scan code must be verified against SMSA's status lookup",
      ],
    };
  }
  async trackAwbs(awbs: string[]): Promise<TrackResult> {
    this.calls++;
    if (this.failMode === "unavailable") throw new SourceHttpError("HTTP 503 after 5 attempt(s) (demo outage)", 503, true);
    const want = new Set(awbs.map((a) => a.toUpperCase()));
    const found = this.shipments.filter((s) => want.has(s.awb.toUpperCase()) || (s.parentAwb && want.has(s.parentAwb.toUpperCase())));
    const foundAwbs = new Set(found.map((s) => s.awb.toUpperCase()));
    return { shipments: found, notFound: awbs.filter((a) => !foundAwbs.has(a.toUpperCase())), errors: [] };
  }
  async listShipments(args: { since: Date; cursor: string | null }) {
    if (this.failMode === "unavailable") throw new SourceHttpError("HTTP 503 (demo outage)", 503, true);
    const list = this.shipments.filter((s) => s.events.some((e) => e.occurredAt >= args.since) || (s.bookedAt && s.bookedAt >= args.since));
    return { shipments: list, nextCursor: null };
  }
}
