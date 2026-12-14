/**
 * Plain-English help texts for the logistics team (docs/OPS_DASHBOARD.md §B.7).
 * Shown by <Help k="…" /> next to column headers, KPI cards, the stage legend and the
 * "Send to ALEX" button.
 */
import { DELIVERY_LATE_AFTER_DAYS } from "@/domain/order-stage";

export type GlossaryKey = "awb" | "awb_lines" | "geohaul" | "stage" | "late" | "picked_up" | "processed" | "me" | "ksa" | "openclaw" | "ask_alex" | "on_time" | "tracking" | "age";

export const GLOSSARY: Record<GlossaryKey, { term: string; text: string }> = {
  awb: { term: "AWB", text: "Air waybill – the carrier's shipping label number. One AWB = one parcel." },
  awb_lines: {
    term: "AWB lines entered or uploaded",
    text: 'Every AWB line this person typed or uploaded in a file. One order can have several lines and re-uploading a file counts again, so this can be higher than "Processed" above.',
  },
  geohaul: { term: "GeoHaul", text: "KSA parcels travel with GeoHaul. Click 'Track on GeoHaul' to see the latest status on GeoHaul's website." },
  stage: {
    term: "stage",
    text: "Where the order is right now: New (no AWB yet) → AWB created (waiting for pickup) → On the way → Out for delivery → Delivered. Waiting means we are holding it on purpose; Problem means a person must fix something.",
  },
  late: {
    term: "Late",
    text: `An order is late when it missed the time it should have moved: a New order that should already have left the warehouse, an AWB the carrier did not pick up in time, or a parcel picked up more than ${DELIVERY_LATE_AFTER_DAYS} days ago and still not delivered.`,
  },
  picked_up: { term: "picked up", text: "The carrier scanned the parcel when collecting it from our warehouse." },
  processed: { term: "processed", text: "An AWB was created for the order." },
  me: { term: "ME", text: "ME store – babybrezzaae (UAE warehouse, also ships to Oman, Kuwait, Bahrain, Qatar)." },
  ksa: { term: "KSA", text: "KSA store – Saudi Arabia." },
  openclaw: {
    term: "ALEX (OpenClaw)",
    text: "ALEX (OpenClaw) is your order-processing agent. 'Send to ALEX' asks it to create AWBs and process these orders with its own tools. This app does not create AWBs itself.",
  },
  ask_alex: { term: "Ask Alex", text: "Ask Alex is the chat assistant in this app. It answers questions and can suggest actions you confirm." },
  on_time: { term: "On-time %", text: "Share of items (order lines) due in this period that were handed to the carrier before their cut-off time. One order can have several items." },
  tracking: {
    term: "tracking",
    text: "The latest news from the carrier for this order's AWB. Words in quotes come straight from the carrier and are not confirmed yet.",
  },
  age: { term: "age", text: "How long ago the customer placed the order." },
};
