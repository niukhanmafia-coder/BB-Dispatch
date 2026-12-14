/**
 * Alex: persisted chats, proposals that need confirmation, the Sonnet-only model guard,
 * the budget cap and built-in memory. No API key is set, so answers are rule-based.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { actorFor, demoDb, obligations, schema as s } from "./helpers";
import { chatWithAlex, deleteConversation, getConversation } from "@/alex/alex";
import { cancelAction, executeAction, proposeAction } from "@/alex/actions";
import { budgetStatus, costOf, modelLabel, recordUsage, resolveModel } from "@/alex/config";
import { maskPersonal, recall, saveNote } from "@/alex/memory";

let db: DB;
beforeAll(async () => {
  db = await demoDb();
});

describe("Alex chats", () => {
  it("stores both turns and only the owner can read or delete the conversation", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const cs = await actorFor(db, "cs@demo.local");
    const r = await chatWithAlex(db, lead, { question: "What is overdue right now?" });
    expect(r.mode).toBe("deterministic");
    expect(r.content).toMatch(/Overdue/);
    const again = await chatWithAlex(db, lead, { question: "And washers?", conversationId: r.conversationId });
    expect(again.conversationId).toBe(r.conversationId);
    const conv = await getConversation(db, lead, r.conversationId);
    expect(conv?.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(await getConversation(db, cs, r.conversationId)).toBeNull();
    await expect(chatWithAlex(db, cs, { question: "hi", conversationId: r.conversationId })).rejects.toThrow(/not found/);
    expect(await deleteConversation(db, cs, r.conversationId)).toBe(false);
    expect(await deleteConversation(db, lead, r.conversationId)).toBe(true);
  });
});

describe("Alex proposals", () => {
  it("nothing changes until the asking user confirms; it runs once, audited as via Alex", async () => {
    const lead = await actorFor(db, "lead@demo.local");
    const dispatcher = await actorFor(db, "dispatch@demo.local");
    const { conversationId } = await chatWithAlex(db, lead, { question: "Assign ME #1003 to dispatch" });
    const ob = (await obligations(db, "me", "#1003"))[0];
    const p = await proposeAction(db, lead, conversationId, "assign_items", { itemIds: [ob.id], ownerUserId: dispatcher.id, nextAction: "Chase pickup" });
    expect(p.proposed).toBe(true);
    expect(p.summary).toMatch(/ME #1003/);
    const [before] = await db.select().from(s.obligations).where(eq(s.obligations.id, ob.id));
    expect(before.ownerUserId).not.toBe(dispatcher.id);

    // Logistics has no Alex at all; another Alex user cannot run someone else's proposal.
    await expect(executeAction(db, dispatcher, p.actionId!)).rejects.toThrow(/alex\.use/);
    await expect(executeAction(db, await actorFor(db, "cs@demo.local"), p.actionId!)).rejects.toThrow(/not found/);
    const r = await executeAction(db, lead, p.actionId!);
    expect(r.status).toBe("done");
    const [after] = await db.select().from(s.obligations).where(eq(s.obligations.id, ob.id));
    expect(after.ownerUserId).toBe(dispatcher.id);
    await expect(executeAction(db, lead, p.actionId!)).rejects.toThrow(/already/);
    const audits = await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, ob.id));
    expect(audits.some((a) => a.actorLabel.endsWith("via Alex"))).toBe(true);
  });

  it("refuses actions outside the user's role and invalid ids, and cancel leaves data alone", async () => {
    const cs = await actorFor(db, "cs@demo.local");
    const { conversationId } = await chatWithAlex(db, cs, { question: "approve sop" });
    const denied = await proposeAction(db, cs, conversationId, "decide_sop_experiment", { experimentId: "00000000-0000-4000-8000-000000000000", decision: "approved" });
    expect(denied.proposed).toBe(false);
    expect(denied.error).toMatch(/cannot/);
    const bad = await proposeAction(db, cs, conversationId, "update_preorder_eta", { itemId: "00000000-0000-4000-8000-000000000000", promisedDate: "2027-01-10", reason: "Supplier delay" });
    expect(bad.proposed).toBe(false);
    const unknown = await proposeAction(db, cs, conversationId, "create_awb", {});
    expect(unknown.proposed).toBe(false);

    const ksaOb = (await obligations(db, "ksa", "#2006"))[0];
    const outOfScope = await proposeAction(db, cs, conversationId, "place_hold", { itemId: ksaOb.id, reasonCode: "customer_request", reason: "Customer asked to wait" });
    if (!cs.storeIds.includes("ksa")) expect(outOfScope.proposed).toBe(false);

    const meOb = (await obligations(db, "me", "#1008"))[0];
    const hold = await proposeAction(db, cs, conversationId, "place_hold", { itemId: meOb.id, reasonCode: "customer_request", reason: "Customer asked to wait" });
    expect(hold.proposed).toBe(true);
    expect(await cancelAction(db, cs, hold.actionId!)).toBe(true);
    const holds = await db.select().from(s.holds).where(eq(s.holds.obligationId, meOb.id));
    expect(holds.filter((h) => h.reason === "Customer asked to wait")).toHaveLength(0);
  });
});

describe("Sonnet-only model and budget", () => {
  it("accepts only Claude Sonnet model ids", () => {
    expect(resolveModel(undefined)).toBe("claude-sonnet-5-5");
    expect(resolveModel("claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(resolveModel("claude-opus-5-5")).toBe("claude-sonnet-5-5");
    expect(resolveModel("claude-fable-5-2")).toBe("claude-sonnet-5-5");
    expect(resolveModel("gpt-5")).toBe("claude-sonnet-5-5");
    expect(modelLabel("claude-sonnet-5-5")).toBe("Sonnet 5.5");
  });
  it("costs calls at Sonnet prices and blocks AI when the month's budget is spent", async () => {
    expect(costOf("claude-sonnet-5-5", { input_tokens: 1_000_000, output_tokens: 100_000 })).toBeCloseTo(3, 5);
    const lead = await actorFor(db, "lead@demo.local");
    expect((await budgetStatus(db, lead.id)).blocked).toBeNull();
    await recordUsage(db, { userId: lead.id, kind: "chat", model: "claude-sonnet-5-5", usage: [{ input_tokens: 5_000_000, output_tokens: 8_000_000 }] });
    const b = await budgetStatus(db, lead.id);
    expect(b.monthUsd).toBeGreaterThan(80);
    expect(b.blocked).toMatch(/budget reached/);
  });
});

describe("built-in memory", () => {
  it("masks contact details, keeps notes private to their owner, and recalls earlier chats", async () => {
    expect(maskPersonal("mail a@b.com or call +971 50 123 4567, AWB 290012345678")).toBe("mail [email removed] or call [phone removed], AWB 290012345678");
    const wh = await actorFor(db, "warehouse.me@demo.local");
    const cs = await actorFor(db, "cs@demo.local");
    await saveNote(db, wh, { content: "Prefers the 15:00 run for bundles with washers" });
    expect((await recall(db, wh, "which run for bundles")).some((h) => h.text.includes("15:00 run"))).toBe(true);
    expect((await recall(db, cs, "which run for bundles")).some((h) => h.text.includes("15:00 run"))).toBe(false);
    await chatWithAlex(db, wh, { question: "Remind me about the zebra pallet audit" });
    expect((await recall(db, wh, "zebra pallet")).some((h) => h.source === "chat")).toBe(true);
  });
});
