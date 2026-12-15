/**
 * The operations board at "/" (docs/PIVOT.md "Kanban stages"): the filter and score logic,
 * the New task card form check, the task detail action (permission, store, recipient only on
 * demand), the task actions' validation through the board's form fields, and the rendered page
 * per role (no customer data on cards, task cards hidden from Logistics).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { DB } from "@/db/client";
import { ANCHOR, actorFor, demoDb, order } from "./helpers";
import type { Actor } from "@/services/actor";

const h = vi.hoisted(() => ({ user: null as null | { id: string; email: string; name: string; role: string; storeIds: string[] } }));
vi.mock("@/auth/session", async (orig) => ({ ...(await orig<typeof import("@/auth/session")>()), getCurrentUser: async () => h.user, requireUser: async () => h.user }));
vi.mock("@/auth/actor", async (orig) => ({
  ...(await orig<typeof import("@/auth/actor")>()),
  requireActor: async () => {
    if (!h.user) throw new Error("not signed in");
    return { user: h.user, actor: { id: h.user.id, name: h.user.name, role: h.user.role, storeIds: h.user.storeIds } };
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: vi.fn(), delete: vi.fn() }), headers: async () => new Headers() }));
vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), prefetch: vi.fn() }) }));

import { loadKanban, type KanbanOrderCard, type KanbanTaskCard } from "@/services/kanban";
import { createTask } from "@/services/ops-tasks";
import { boardForRole, boardHref, cardMatches, filterBoard, readBoardParams, scoreStrip, searchKey } from "@/components/board/board-view";
import { stageLabelFor, stuckReasonFor } from "@/components/board/stage-style";
import { boardHref as funnelBoardHref } from "@/domain/funnel";
import { notifyText, taskButtons, taskTimeline, validateTaskForm, type TaskFormValues } from "@/components/board/task-rules";
import { taskDetailAction } from "@/app/actions/board";
import { cancelTaskAction, createTaskAction, pushTaskAction } from "@/app/actions/ops-tasks";

const KEY = Buffer.alloc(32, 7).toString("base64");
const RECIPIENT = { name: "Huda Al Mansouri", phone: "+971 50 123 4567", address: "Villa 12, Street 4, Al Barsha 2", city: "Dubai", country: "United Arab Emirates" };
const PII = ["Huda", "Mansouri", "+971 50 123 4567", "Villa 12", "Al Barsha"];

let db: DB;
let maya: Actor; // Operations Specialist
let meTaskId: string;
let meTaskCode: string;

const userOf = async (email: string) => {
  const a = await actorFor(db, email);
  return { id: a.id!, email, name: a.name, role: a.role, storeIds: a.storeIds };
};

beforeAll(async () => {
  db = await demoDb();
  maya = await actorFor(db, "ops@demo.local");
  vi.stubEnv("TOKEN_ENCRYPTION_KEY", KEY);
  const t = await createTask(db, maya, { storeId: "me", kind: "foc_awb", title: "FOC for influencer", instruction: "Create AWB for FOC", lines: [{ sku: "FDM-0001", qty: 2 }], recipient: RECIPIENT }, { now: ANCHOR });
  meTaskId = t.taskId;
  meTaskCode = t.code;
  vi.unstubAllEnvs();
});
beforeEach(() => {
  h.user = null;
  vi.stubEnv("TOKEN_ENCRYPTION_KEY", KEY);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const form = (fields: Record<string, string | string[]>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  return fd;
};

describe("board filters and score (pure)", () => {
  it("reads the URL filters, keeping only the user's stores", () => {
    expect(readBoardParams({}, ["me", "ksa"])).toEqual({ store: "all", stuckOnly: false, q: "", stage: null });
    expect(readBoardParams({ store: "KSA", stuck: "1", q: "  #1001  " }, ["me", "ksa"])).toEqual({ store: "ksa", stuckOnly: true, q: "#1001", stage: null });
    // The funnel's links: ?stage=<column>&stuck=1. Unknown stages are ignored.
    expect(readBoardParams({ stage: "sent_to_alex", stuck: "1" }, ["me"])).toMatchObject({ stage: "sent_to_alex", stuckOnly: true });
    expect(readBoardParams({ stage: "nope" }, ["me"]).stage).toBeNull();
    expect(readBoardParams({ stage: "<script>" }, ["me"]).stage).toBeNull();
    expect(boardHref({ stage: "ready", stuckOnly: true })).toBe("/?stuck=1&stage=ready");
    expect(readBoardParams({ store: "ksa" }, ["me"]).store).toBe("all");
    expect(readBoardParams({}, ["me", "ksa"], "me").store).toBe("me");
    expect(readBoardParams({ q: "x".repeat(200) }, ["me"]).q).toHaveLength(60);
    expect(readBoardParams({ q: "a\u0000b" }, ["me"]).q).toBe("a b");
    expect(boardHref({ store: "me", stuckOnly: true, q: "T-1" })).toBe("/?store=me&stuck=1&q=T-1");
    expect(boardHref({ store: "all" })).toBe("/");
  });

  it("search matches order number, task code and AWB, ignoring case, # and dashes", () => {
    expect(searchKey("#ME-1001")).toBe("ME1001");
    const o = { type: "order", orderNumber: "#1001", awb: "GH91910B" } as KanbanOrderCard;
    const t = { type: "task", code: "T-12", awb: null } as KanbanTaskCard;
    expect(cardMatches(o, "1001")).toBe(true);
    expect(cardMatches(o, "gh9191")).toBe(true);
    expect(cardMatches(o, "T-12")).toBe(false);
    expect(cardMatches(t, "t12")).toBe(true);
    expect(cardMatches(t, "#1001")).toBe(false);
    expect(cardMatches(t, "  ")).toBe(true);
  });

  it("filters the real board without changing the column order, and scores the whole board", async () => {
    const board = await loadKanban(db, maya, { now: ANCHOR, cardLimit: 1_000_000 });
    const all = filterBoard(board, { stuckOnly: false, q: "" });
    expect(all.filtered).toBe(false);
    expect(all.columns.map((c) => c.stage)).toEqual(board.columns.map((c) => c.stage));
    expect(all.matching).toBe(board.totals.cards);
    for (const c of all.columns) expect(c.matching).toBe(c.total);

    const stuck = filterBoard(board, { stuckOnly: true, q: "" });
    expect(stuck.matching).toBe(board.totals.stuck);
    expect(stuck.columns.every((c) => c.shown.every((x) => x.stuck))).toBe(true);
    expect(stuck.columns.find((c) => c.stage === "delivered")!.matching).toBe(0);

    const o = await order(db, "me", "#1026");
    const one = filterBoard(board, { stuckOnly: false, q: o.orderNumber });
    expect(one.columns.flatMap((c) => c.shown).some((c) => c.id === o.id)).toBe(true);
    expect(one.matching).toBeLessThan(board.totals.cards);

    const task = filterBoard(board, { stuckOnly: false, q: meTaskCode.toLowerCase() });
    expect(task.columns.flatMap((c) => c.shown).map((c) => c.id)).toContain(meTaskId);

    // A small render cap leaves the rest counted as hidden.
    const capped = filterBoard(board, { stuckOnly: false, q: "" }, 1);
    for (const c of capped.columns) expect(c.hidden).toBe(Math.max(0, c.total - 1));

    // The funnel's ring links narrow the board to that column (and its stuck cards).
    for (const col of board.columns) {
      const href = funnelBoardHref(col.stage, col.stuck);
      const sp = Object.fromEntries(new URL(href, "https://x.test").searchParams);
      const v = filterBoard(board, readBoardParams(sp, maya.storeIds));
      expect(v.filtered).toBe(true);
      expect(v.columns.map((c) => c.stage)).toEqual([col.stage]);
      expect(v.matching).toBe(col.stuck > 0 ? col.stuck : col.total);
      if (col.stuck > 0) expect(v.columns[0].shown.every((x) => x.stuck && x.stage === col.stage)).toBe(true);
    }

    const score = scoreStrip(board, ANCHOR);
    expect(score.stuck).toBe(board.totals.stuck);
    expect(score.cards).toBe(board.totals.cards);
    const oldest = Math.max(...board.columns.map((c) => c.oldestStuckHours ?? -1));
    expect(score.oldestStuckHours).toBe(oldest < 0 ? null : oldest);
    expect(score.deliveredToday).toBeLessThanOrEqual(board.columns.find((c) => c.stage === "delivered")!.total);
  });
});

describe("New task card form check (pure)", () => {
  const base: TaskFormValues = { kind: "foc_awb", store: "me", title: "FOC", instruction: "Create AWB for FOC", carrier: "", lines: [{ sku: "fdm-0001", qty: "2" }], recipient: { ...RECIPIENT } };
  it("accepts a complete FOC card and an 'other' task with just an instruction", () => {
    expect(validateTaskForm(base, ["me", "ksa"])).toEqual([]);
    expect(validateTaskForm({ ...base, kind: "other", lines: [{ sku: "", qty: "" }], recipient: { name: "", phone: "", address: "", city: "", country: "" } }, ["me"])).toEqual([]);
  });

  it("names the fields to fix and never repeats the recipient's details", () => {
    const errs = validateTaskForm(
      { ...base, store: "ksa", title: " ", carrier: "dhl", lines: [{ sku: "bad sku!", qty: "0" }, { sku: "", qty: "3" }], recipient: { ...RECIPIENT, phone: "call Huda", city: "" } },
      ["me"],
    );
    const fields = errs.map((e) => e.field);
    expect(fields).toEqual(expect.arrayContaining(["store", "title", "carrier", "sku-0", "qty-0", "sku-1", "recipient_city", "recipient_phone"]));
    const text = errs.map((e) => e.message).join(" ");
    for (const p of [...PII, "call Huda"]) expect(text).not.toContain(p);
  });

  it("an FOC card needs SKUs and a recipient; any task needs SKUs or an instruction", () => {
    const empty = { name: "", phone: "", address: "", city: "", country: "" };
    const errs = validateTaskForm({ ...base, instruction: "", lines: [], recipient: empty }, ["me"]);
    expect(errs.map((e) => e.field)).toEqual(expect.arrayContaining(["lines", "recipient_name", "recipient_phone", "recipient_address", "recipient_city", "recipient_country", "instruction"]));
    expect(validateTaskForm({ ...base, title: "x".repeat(121) }, ["me"]).map((e) => e.field)).toEqual(["title"]);
    expect(validateTaskForm({ ...base, lines: Array.from({ length: 21 }, (_, i) => ({ sku: `S${i}`, qty: "1" })) }, ["me"]).map((e) => e.field)).toEqual(["lines"]);
  });

  it("buttons, delivery words and the timeline follow the stored stage", () => {
    expect(taskButtons({ stage: "new", notifyStatus: null })).toEqual({ push: "Send to ALEX", cancel: true, done: false });
    expect(taskButtons({ stage: "sent_to_alex", notifyStatus: "sent" }).push).toBeNull();
    expect(taskButtons({ stage: "sent_to_alex", notifyStatus: "failed" }).push).toBe("Retry sending");
    expect(taskButtons({ stage: "exception", notifyStatus: "sent" }).push).toBe("Send again");
    expect(taskButtons({ stage: "exception", notifyStatus: "sent", recipientPurged: true }).push).toBeNull();
    expect(taskButtons({ stage: "done", notifyStatus: "sent" })).toEqual({ push: null, cancel: false, done: false });
    expect(notifyText("new", null).text).toBe("Not sent yet");
    expect(notifyText("sent_to_alex", "failed")).toEqual({ text: "Not delivered", tone: "red" });
    const tl = taskTimeline({
      createdAt: "2026-12-09T08:00:00.000Z",
      createdByName: "Maya",
      stage: "awb_created",
      stageChangedAt: "2026-12-09T10:00:00.000Z",
      acknowledgedAt: "2026-12-09T09:00:00.000Z",
      resultStatus: "processed",
      resultAt: "2026-12-09T10:00:00.000Z",
      awb: "GH123",
      closedAt: null,
      parcel: { handoverAt: "2026-12-09T12:00:00.000Z", deliveredAt: null, latestEvent: "<b>Arrived</b>", latestEventAt: "2026-12-09T13:00:00.000Z" },
    });
    expect(tl.map((e) => e.text)).toEqual(["Created by Maya", "ALEX confirmed it has the task", "ALEX reported AWB GH123", "Carrier picked it up", "Carrier: <b>Arrived</b>"]);
  });
});

describe("task detail action", () => {
  it("needs openclaw.view and the task's store; the recipient is only in the detail", async () => {
    h.user = await userOf("ops@demo.local");
    const r = await taskDetailAction(meTaskId);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.task.code).toBe(meTaskCode);
    expect(r.task.recipient).toEqual(RECIPIENT);
    expect(r.task.buttons).toEqual({ push: "Send to ALEX", cancel: true, done: false });
    expect(r.task.lines).toEqual([{ sku: "FDM-0001", qty: 2 }]);
    expect(r.task.timeline[0].text).toMatch(/^Created by /);
    // Dates are plain strings for the browser.
    expect(typeof r.task.createdAt).toBe("string");

    // Warehouse ME can view task cards (openclaw.view) but has no buttons.
    h.user = await userOf("warehouse.me@demo.local");
    const w = await taskDetailAction(meTaskId);
    expect(w.ok && w.task.recipient?.name).toBe(RECIPIENT.name);
    expect(w.ok && w.task.buttons).toEqual({ push: null, cancel: false, done: false });

    // Another store's warehouse: not found (never "forbidden", so ids reveal nothing).
    h.user = await userOf("warehouse.ksa@demo.local");
    expect(await taskDetailAction(meTaskId)).toEqual({ ok: false, message: "Task not found. It may be in another store." });

    // Logistics has no ALEX access at all.
    h.user = await userOf("dispatch@demo.local");
    expect(await taskDetailAction(meTaskId)).toEqual({ ok: false, message: "You do not have permission to see task cards." });

    h.user = await userOf("ops@demo.local");
    expect(await taskDetailAction("not-a-uuid")).toEqual({ ok: false, message: "Task not found" });
    expect((await taskDetailAction("00000000-0000-4000-8000-000000000000")).ok).toBe(false);
  });

  it("the board's form fields go through the task actions with permission and validation", async () => {
    // Customer Service may view tasks but not create them.
    h.user = await userOf("cs@demo.local");
    expect(await createTaskAction(null, form({ store: "me", kind: "other", title: "x", instruction: "y" }))).toEqual({ ok: false, message: "You do not have permission for this action." });

    h.user = await userOf("ops@demo.local");
    // Incomplete recipient: the message names the fields, never the values.
    const bad = await createTaskAction(null, form({ store: "me", kind: "foc_awb", title: "FOC", sku: ["FDM-0001"], qty: ["1"], recipient_name: RECIPIENT.name, recipient_phone: RECIPIENT.phone, recipient_address: "", recipient_city: "", recipient_country: "" }));
    expect(bad?.ok).toBe(false);
    expect(bad?.message).toMatch(/Recipient: fill in address, city, country/);
    for (const p of PII) expect(bad?.message).not.toContain(p);

    // "Save as New" (push=0) then "Send to ALEX" from the panel.
    const ok = await createTaskAction(
      null,
      form({ store: "ksa", kind: "foc_awb", title: "FOC KSA", instruction: "Create AWB for FOC", carrier: "geohaul", push: "0", sku: ["FDM-0001", ""], qty: ["1", ""], recipient_name: RECIPIENT.name, recipient_phone: RECIPIENT.phone, recipient_address: RECIPIENT.address, recipient_city: "Riyadh", recipient_country: "Saudi Arabia" }),
    );
    expect(ok?.ok).toBe(true);
    expect(ok?.message).toMatch(/^Task T-\d+ created\.$/);
    for (const p of PII) expect(ok?.message).not.toContain(p);
    const code = ok!.message!.match(/T-\d+/)![0];
    const board = await loadKanban(db, maya, { now: new Date(), cardLimit: 1_000_000 });
    const card = board.columns.flatMap((c) => c.cards).find((c) => c.type === "task" && c.code === code)!;
    expect(card.stage).toBe("new");
    const pushed = await pushTaskAction(null, form({ taskId: card.id }));
    expect(pushed?.ok).toBe(true);
    const after = await taskDetailAction(card.id);
    expect(after.ok && after.task.stage).toBe("sent_to_alex");
    expect(after.ok && after.task.buttons.done).toBe(true);
    // Cancel needs a reason.
    expect(await cancelTaskAction(null, form({ taskId: card.id, reason: "" }))).toEqual({ ok: false, message: "Give a reason for cancelling" });
    expect((await cancelTaskAction(null, form({ taskId: card.id, reason: "Sent by mistake" })))?.ok).toBe(true);
  });
});

describe("wording without ALEX (Logistics)", () => {
  it("renames the ALEX column and stuck reason only for people without ALEX access", () => {
    expect(stageLabelFor("sent_to_alex", "Sent to ALEX", true)).toBe("Sent to ALEX");
    expect(stageLabelFor("sent_to_alex", "Sent to ALEX", false)).toBe("AWB requested");
    expect(stageLabelFor("new", "New", false)).toBe("New");
    expect(stuckReasonFor("With ALEX for 5 h – no AWB yet", false)).toBe("AWB requested 5 h ago – not created yet");
    expect(stuckReasonFor("With ALEX for 5 h – no AWB yet", true)).toBe("With ALEX for 5 h – no AWB yet");
    expect(stuckReasonFor("New for 3 days – needs a check", false)).toBe("New for 3 days – needs a check");
    expect(stuckReasonFor("Something ALEX said", false)).toBe("Waiting for the AWB");
    expect(stuckReasonFor(null, false)).toBeNull();
  });

  it("boardForRole leaves the board alone with ALEX access and relabels it without", async () => {
    const b = await loadKanban(db, maya, { store: "all", now: ANCHOR });
    expect(boardForRole(b, true)).toBe(b);
    const plain = boardForRole(b, false);
    const text = JSON.stringify(plain.columns.map((c) => [c.label, c.help, c.cards.map((x) => x.stuckReason)]));
    expect(text).not.toContain("ALEX");
    expect(plain.columns.map((c) => c.total)).toEqual(b.columns.map((c) => c.total));
  });
});

describe("board page", () => {
  const render = async (email: string, sp: Record<string, string> = {}) => {
    h.user = await userOf(email);
    const { default: BoardPage } = await import("@/app/(app)/page");
    return renderToStaticMarkup((await BoardPage({ searchParams: Promise.resolve(sp) })) as never);
  };

  it("shows every column, the score strip and task cards for the Operations Specialist, with no customer data", async () => {
    const html = await render("ops@demo.local");
    for (const label of ["New", "Pre-order hold", "Ready to process", "Sent to ALEX", "AWB created", "Picked up", "In transit", "Delivered", "Exception"]) expect(html, label).toContain(`>${label}</span>`);
    expect(html).toContain("Stuck now");
    expect(html).toContain("Oldest stuck");
    expect(html).toContain("Delivered today");
    expect(html).toContain("New task card");
    expect(html).toContain(`>${meTaskCode}<`);
    expect(html).toContain("Send to ALEX");
    expect(html).toContain('href="/orders/');
    expect(html).toContain("Live · updates every 30 s");
    for (const p of PII) expect(html).not.toContain(p);
    // Columns in spec order.
    const pos = ["Pre-order hold", "Ready to process", "Sent to ALEX", "AWB created", "Picked up", "In transit", "Delivered", "Exception"].map((l) => html.indexOf(`>${l}</span>`));
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
  });

  it("Logistics sees orders but no task cards, no New task card and no Send to ALEX", async () => {
    const html = await render("dispatch@demo.local");
    expect(html).toContain('href="/orders/');
    expect(html).not.toContain(`>${meTaskCode}<`);
    expect(html).not.toContain("task code");
    expect(html).not.toContain("New task card");
    expect(html).not.toContain("Send to ALEX</button>");
    expect(html).not.toContain("Needs an AWB: send it to ALEX");
    // No ALEX at all in what Logistics reads: column labels, help, stuck reasons, titles.
    expect(html).toContain(">AWB requested</span>");
    expect(html.replace(/<script[\s\S]*?<\/script>/g, "")).not.toMatch(/ALEX/);
  });

  it("search, stuck only and store filters narrow the cards", async () => {
    const o = await order(db, "me", "#1026");
    const one = await render("ops@demo.local", { q: o.orderNumber });
    expect(one).toContain(`href="/orders/${o.id}"`);
    expect(one).toMatch(/\d+ cards? match/);
    expect(one).toContain(">Clear</a>");

    const ksa = await render("ops@demo.local", { store: "ksa" });
    expect(ksa).not.toContain(`>${meTaskCode}<`);
    expect(ksa).not.toContain(`href="/orders/${o.id}"`);

    const stuck = await render("ops@demo.local", { stuck: "1" });
    expect(stuck).toContain("match these filters");
    // A KSA-only user asking for ME gets their own stores.
    const noura = await render("cs.ksa@demo.local", { store: "me" });
    expect(noura).not.toContain(`>${meTaskCode}<`);
    expect(noura).not.toContain(`href="/orders/${o.id}"`);
  });
});
