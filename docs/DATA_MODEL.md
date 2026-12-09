# Data model and rules

The schema is in `src/db/schema.ts`; the migrations are in `drizzle/`. All timestamps are stored in UTC. They are displayed, and deadlines computed, in **Asia/Dubai** (GST, UTC+4).

## Dimensions kept separate

| Field | Example | Never inferred from |
|---|---|---|
| **Store** (`stores`) | `me`, `ksa`: separate Shopify shops | shipping country |
| **Shipping country** | AE, SA, KW, OM, QA, BH | store |
| **Warehouse** (`warehouses`) | Dubai WH, Riyadh WH | store or country |
| **Carrier account / lane** (`carrier_accounts`, `lanes`) | `smsa-uae → AE`, `geohaul-ksa → SA` | warehouse |

ME #1001 and KSA #1001 are different orders. They are keyed by `(store_id, shopify_order_id)` and never merged.

## Unit of work: the obligation

`obligations` has one row per **store + order + line + physical component SKU**. A bundle line expands through `bundle_components`, e.g. `BND-FPA-BWP-W` gives 1× FPA-0001 + 1× BRZ0103, with quantities multiplied by `qty_per_unit`.

```
ordered_qty                (line quantity × qty per unit)
− canceled_qty             (refunds/removals; Shopify currentQuantity, subtracted once)
− closed_by_evidence_qty   (Lead-verified closure, e.g. a refund handled outside Shopify)
− handed_over_qty          (allocated to parcels with a verified possession scan)
= still_owed_qty
```

`packed_qty`, `booked_qty` and `delivered_qty` track progress. Each obligation also stores:

- `first_eligible_at`, `due_by`, the `calendar_version_id` used, `run_date` and `run_slot`;
- `owner_user_id`, `next_action` and `next_action_due_at`;
- `blocked_reasons`, when it is not eligible.

### Reconciliation bases

The same obligations are rolled up three ways:

- **Line / SKU × order**: the dispatch queue.
- **SKU basis**: owed units per physical SKU across orders, for picking and stock.
- **Order basis**: an order is open while any of its obligations still owes.

## Evidence chain

| Table | What it holds |
|---|---|
| `orders`, `order_lines`, `shopify_fulfillments` | The Shopify administrative record. A fulfillment is **not** proof of shipment. |
| `parcels` | Carrier consignments. Master/piece structure via `parent_parcel_id`. Each parcel records how it was matched (`match_status`, `match_basis`). |
| `carrier_events` | Raw scans: `raw_code`, `mapped_status`, `mapping_verified`, the original local time and zone, and `dedupe_key`. |
| `allocations` | Units of an obligation inside a parcel. One allocation per unit set, so a master and its pieces are never double-counted. |
| `evidence` | Packing, handover proof, closures, manifests. Reviewed by someone other than the submitter. |
| `holds` | Order- or component-level holds with reason, placed/confirmed/released by. |
| `fulfillment_splits` | Split decisions for multi-SKU bundles: ship now / deferred, AWB, required declared value, approval. |
| `review_cases` | Conflicts and exceptions, each with an owner role, a due time and a next action. Deduplicated by `dedupe_key`. |
| `audit_log` | Every state change and every user action, with actor and payload. |

### Matching

Matching uses exact identifiers only, in this order:

1. Store-prefixed reference (`ME-1001`).
2. Shopify fulfillment tracking number.
3. Packing manifest.

A bare reference that exists in both stores becomes an *ambiguous reference* case. Duplicate AWBs, orphan parcels and unmapped codes also open cases. Nothing is fuzzy-matched.

### Handover

`handover_at` is the **earliest** carrier event whose code is mapped to a possession status **and verified**. Out-of-order or duplicate events do not change it.

- A label alone, a booking alone, a Shopify fulfillment, or a GeoHaul consignment does not establish handover.
- A delivery failure after pickup opens a carrier exception and keeps the handover.
- Lead-reviewed proof, such as a signed pickup sheet, can establish handover; the basis is recorded.

## SLA

Calendars live in `carrier_calendars`. They are **versioned** by effective date, and a deadline records the version it used.

**SMSA (current SOP)**

| Day | Runs | Cutoff |
|---|---|---|
| Mon–Fri | 10:00 and 15:00 | 16:00 |
| Sat | 10:00 | 13:00 *(assumed; confirm)* |
| Sun | closed | — |

**GeoHaul**: a labelled placeholder (Sun–Thu, 11:00 run, 14:00 cutoff) until GeoHaul confirms.

**Deadline**: the cutoff on the **next working day** after the item became eligible. Holidays in the calendar are skipped.

An item becomes eligible when all of these hold:

- paid, or COD approved by tag;
- not on hold;
- stock available for its SKU;
- shipping details valid;
- the destination's rules met (e.g. Oman consignee ID present).

Preorders are excluded until they are released. Release starts the clock; the original promised ETA is kept for reporting.

## Washers

- BRZ0103 (White) and BRZ0190 (Black) obligations are tracked in the buckets: Release needed, Booked / no pickup, Held, Needs review, Handed over (plus Preorder and Closed).
- **FPA exception**: in an FPA + washer bundle, the FPA may ship alone. The washer stays owed and the standalone FPA value must be declared on the AWB. Washer + tablets bundles get no exception.
- **Restock proposals** are generated oldest-first. They skip fully refunded and held items, and need Lead approval.
- The imported washer sheet (`washer_ledger_entries`) is reference only. Differences are shown; verified state wins.

## Operations tables

| Table | Use |
|---|---|
| `source_connections`, `sync_runs` | Per-source status, watermark, freshness, and the result of each run |
| `jobs` | Worker queue (dedupe key, attempts, backoff) |
| `import_batches` | Every CSV import, with accepted/rejected rows and a limits note |
| `status_mappings` | Carrier code → status, with a `verified` flag set by an admin |
| `dispatch_batches`, `dispatch_batch_parcels` | Carrier runs and their parcels (packing lists) |
| `alex_briefs`, `alex_activity`, `sop_experiments` | Briefs, the assistant's audit trail, and SOP proposals awaiting Lead approval |
| `users`, `user_stores`, `sessions`, `api_tokens` | Auth: bcrypt passwords, hashed session and API tokens, store scope per user |

## Personal data

Stored:

- shipping country and city;
- whether shipping details are valid;
- Oman consignee ID **status** only.

Not stored: customer names, emails, phone numbers, street addresses, payment details and ID values. Exports and Alex payloads follow the same rule.
