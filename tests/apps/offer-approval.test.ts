import { beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { resolveRuntimePath } from "../../src/core/runtime-paths.js";
import { createOffer, decideOfferApproval, inspectOfferApproval } from "../../src/apps/offer-engine/index.js";
import { hashOfferTerms } from "../../src/apps/offer-engine/offer-approval.js";
import { getEntity, saveEntity, NORMALIZATION_PATHS } from "../../src/normalization/normalization-store.js";
import { ApprovalService } from "../../src/security/approvals/approval-service.js";
import { InMemoryApprovalStore } from "../../src/security/approvals/approval-store.js";
import type { ApprovalRequest } from "../../src/security/approvals/approval-types.js";

const scope = { tenantId: "offer-tenant", environment: "local" as const };
const offerInput = { title: "Discount Audit", type: "audit", price: 1500, currency: "USD",
  deliverables: ["assessment"], timeline: "4 weeks", createdBy: "operator", discountPercent: 20, ...scope };

beforeEach(() => {
  process.env.AJ_APPROVALS_STORE_PATH = resolveRuntimePath("offer-test", "approvals.json");
  rmSync(process.env.AJ_APPROVALS_STORE_PATH, { force: true });
  rmSync(NORMALIZATION_PATHS.entityFile("offer"), { force: true });
});

async function pending() {
  const result = await createOffer(offerInput);
  expect(result.ok).toBe(true);
  expect(result.approvalId).toBeTruthy();
  return { result, input: { offerId: result.offer!.entityId, ...scope } };
}

describe("durable offer approvals", () => {
  it("persists the discount, bidirectional approval binding and seven-day deadline", async () => {
    const { result } = await pending();
    const offer = getEntity("offer", result.offer!.entityId)!;
    const approval = await new ApprovalService().getApprovalById(result.approvalId!);
    expect(offer.price).toBe(1500); // A discount flag must not silently alter supplied pricing.
    expect(offer.discountPercent).toBe(20);
    expect(offer.approval?.status).toBe("pending");
    expect(approval).toMatchObject({ approvalType: "offer_approval", target: offer.entityId,
      clientId: scope.tenantId, environment: "local", targetHash: hashOfferTerms(offer), status: "pending" });
    expect(Date.parse(approval!.expiresAt) - Date.now()).toBe(7 * 86400000);
  });

  it.each([0, 15])("does not create an approval below the manual tier: %s", async (discountPercent) => {
    const result = await createOffer({ ...offerInput, discountPercent });
    expect(result.ok).toBe(true);
    expect(result.approvalId).toBeUndefined();
    expect(await inspectOfferApproval({ offerId: result.offer!.entityId, ...scope })).toMatchObject({ ok: true, canProceed: true });
  });

  it("reconciles generic approval decisions through fresh store instances", async () => {
    const { result, input } = await pending();
    await new ApprovalService().approvePendingRequest({ approvalId: result.approvalId!, actorId: "reviewer", channel: "cli" });
    const inspected = await inspectOfferApproval(input);
    expect(inspected).toMatchObject({ ok: true, canProceed: true, offer: {
      governanceStatus: "approved", approval: { status: "approved", approvedBy: "reviewer" } } });
    expect(getEntity("offer", input.offerId)?.approval?.status).toBe("approved");
    expect((await inspectOfferApproval(input)).canProceed).toBe(true);
  });

  it.each(["deny", "cancel"] as const)("persists %s and requires an explicit new request", async (decision) => {
    const { result, input } = await pending();
    const resolved = await decideOfferApproval({ ...input, decision, actorId: "reviewer" });
    expect(resolved).toMatchObject({ ok: true, canProceed: false,
      offer: { governanceStatus: "rejected", approval: { status: decision === "deny" ? "denied" : "cancelled" } } });
    expect((await inspectOfferApproval(input)).offer?.approval?.approvalId).toBe(result.approvalId);
    expect((await decideOfferApproval({ ...input, decision: "approve", actorId: "reviewer" })).ok).toBe(false);
    const renewed = await decideOfferApproval({ ...input, decision: "request", actorId: "operator" });
    expect(renewed.offer?.approval?.status).toBe("pending");
    expect(renewed.offer?.approval?.approvalId).not.toBe(result.approvalId);
  });

  it.each([false, true])("expires at the exact deadline, including an existing grant: %s", async (approveFirst) => {
    const { result, input } = await pending();
    if (approveFirst) await decideOfferApproval({ ...input, decision: "approve", actorId: "reviewer" });
    const record = await new ApprovalService().getApprovalById(result.approvalId!);
    vi.setSystemTime(new Date(record!.expiresAt));
    expect(await inspectOfferApproval(input)).toMatchObject({ ok: true, canProceed: false,
      offer: { governanceStatus: "rejected", approval: { status: "expired" } } });
    expect((await new ApprovalService().getApprovalById(result.approvalId!))?.status).toBe("expired");
  });

  it("does not duplicate unchanged pending or approved requests", async () => {
    const { result, input } = await pending();
    expect((await decideOfferApproval({ ...input, decision: "request", actorId: "operator" })).offer?.approval?.approvalId).toBe(result.approvalId);
    await decideOfferApproval({ ...input, decision: "approve", actorId: "reviewer" });
    const repeated = await decideOfferApproval({ ...input, decision: "request", actorId: "operator" });
    expect(repeated.canProceed).toBe(true);
    expect(repeated.offer?.approval?.approvalId).toBe(result.approvalId);
  });

  it("allows an operator to revoke an existing grant", async () => {
    const { input } = await pending();
    await decideOfferApproval({ ...input, decision: "approve", actorId: "reviewer" });
    expect(await decideOfferApproval({ ...input, decision: "cancel", actorId: "reviewer" })).toMatchObject({
      ok: true, canProceed: false, offer: { governanceStatus: "rejected", approval: { status: "cancelled" } },
    });
    expect((await inspectOfferApproval(input)).canProceed).toBe(false);
  });

  it("binds a non-local approval to its explicit tenant and environment", async () => {
    const result = await createOffer({ ...offerInput, environment: "staging" });
    expect(result.ok).toBe(true);
    const record = await new ApprovalService().getApprovalById(result.approvalId!);
    expect(record).toMatchObject({ environment: "staging", clientId: scope.tenantId });
    expect((await inspectOfferApproval({ offerId: result.offer!.entityId, ...scope })).ok).toBe(false);
    expect((await inspectOfferApproval({ offerId: result.offer!.entityId, ...scope, environment: "staging" })).ok).toBe(true);
  });

  it("does not overwrite terms changed while approval lookup was awaiting I/O", async () => {
    const store = new InMemoryApprovalStore();
    const approvals = new ApprovalService(store);
    const created = await createOffer(offerInput, { approvals });
    const originalGet = approvals.getApprovalById.bind(approvals);
    vi.spyOn(approvals, "getApprovalById").mockImplementation(async (id) => {
      const record = await originalGet(id);
      const offer = getEntity("offer", created.offer!.entityId)!;
      saveEntity("offer", { ...offer, price: 1600 });
      return record;
    });
    expect((await inspectOfferApproval({ offerId: created.offer!.entityId, ...scope }, { approvals })).canProceed).toBe(false);
    expect(getEntity("offer", created.offer!.entityId)?.price).toBe(1600);
  });

  it("rejects cross-tenant and cross-environment lookup without returning an offer", async () => {
    const { input } = await pending();
    for (const wrong of [{ ...input, tenantId: "other" }, { ...input, environment: "production" as const }]) {
      expect(await inspectOfferApproval(wrong)).toMatchObject({ ok: false, canProceed: false });
      expect((await inspectOfferApproval(wrong)).offer).toBeUndefined();
    }
  });

  it.each(["price", "discountPercent", "scope", "deliverables"] as const)("invalidates an approval when %s changes", async (field) => {
    const { input } = await pending();
    await decideOfferApproval({ ...input, decision: "approve", actorId: "reviewer" });
    const offer = getEntity("offer", input.offerId)!;
    const changes = { price: 1600, discountPercent: 25, scope: "Changed scope", deliverables: ["different assessment"] };
    saveEntity("offer", { ...offer, [field]: changes[field] });
    expect(await inspectOfferApproval(input)).toMatchObject({ ok: false, canProceed: false, offer: { approval: { status: "invalid" } } });
  });

  it.each(["target", "clientId", "environment", "approvalType", "targetHash"] as const)("rejects mismatched approval metadata: %s", async (field) => {
    const { result, input } = await pending();
    const service = new ApprovalService();
    const approval = (await service.getApprovalById(result.approvalId!))!;
    const values = { target: "other", clientId: "other", environment: "production", approvalType: "git_push", targetHash: "wrong" };
    // Persist a tampered record through the synthetic test store file.
    const { PersistentApprovalStore } = await import("../../src/security/approvals/persistent-approval-store.js");
    await new PersistentApprovalStore().save({ ...approval, [field]: values[field] } as ApprovalRequest);
    expect((await inspectOfferApproval(input)).canProceed).toBe(false);
    expect((await inspectOfferApproval(input)).offer?.approval?.status).toBe("invalid");
  });

  it("does not trust an offer's cached approved status or a missing approval", async () => {
    const { input } = await pending();
    const offer = getEntity("offer", input.offerId)!;
    saveEntity("offer", { ...offer, governanceStatus: "approved", approval: { ...offer.approval!, status: "approved" } });
    expect(await inspectOfferApproval(input)).toMatchObject({ canProceed: false, offer: { approval: { status: "pending" } } });
    rmSync(process.env.AJ_APPROVALS_STORE_PATH!, { force: true });
    expect(await inspectOfferApproval(input)).toMatchObject({ ok: false, canProceed: false, offer: { approval: { status: "unavailable" } } });
  });

  it("does not grant approval without recorded decision provenance", async () => {
    const { result, input } = await pending();
    const { PersistentApprovalStore } = await import("../../src/security/approvals/persistent-approval-store.js");
    const record = (await new ApprovalService().getApprovalById(result.approvalId!))!;
    await new PersistentApprovalStore().save({ ...record, status: "approved", approvedBy: null, approvalChannel: null });
    expect(await inspectOfferApproval(input)).toMatchObject({ ok: false, canProceed: false });
  });

  it("keeps request-creation failures pending and permits explicit recovery", async () => {
    const approvals = new ApprovalService(new InMemoryApprovalStore());
    vi.spyOn(approvals, "createApprovalRequest").mockRejectedValue(new Error("synthetic write failure"));
    const result = await createOffer(offerInput, { approvals });
    expect(result.ok).toBe(false);
    const offer = getEntity("offer", result.offer!.entityId)!;
    expect(offer.governanceStatus).toBe("pending");
    expect(offer.approval?.status).toBe("unavailable");
    const retry = await decideOfferApproval({ offerId: offer.entityId, ...scope, decision: "request", actorId: "operator" });
    expect(retry).toMatchObject({ ok: true, canProceed: false, offer: { approval: { status: "pending" } } });
  });

  it("cancels a request whose durable offer link cannot be saved", async () => {
    const store = new InMemoryApprovalStore();
    const approvals = new ApprovalService(store);
    const result = await createOffer(offerInput, { approvals, saveOffer: (offer) => {
      if (offer.approval?.approvalId) throw new Error("synthetic link failure");
      return saveEntity("offer", offer);
    } });
    expect(result.ok).toBe(false);
    expect(getEntity("offer", result.offer!.entityId)?.governanceStatus).toBe("pending");
    expect((await store.list()).map((r) => r.status)).toEqual(["cancelled"]);
  });

  it("recovers a successful durable decision after projection failure", async () => {
    const { input } = await pending();
    const decided = await decideOfferApproval({ ...input, decision: "approve", actorId: "reviewer" }, {
      saveOffer: (offer) => { if (offer.approval?.status === "approved") throw new Error("synthetic projection failure"); return saveEntity("offer", offer); },
    });
    expect(decided).toMatchObject({ ok: false, canProceed: false });
    expect(await inspectOfferApproval(input)).toMatchObject({ ok: true, canProceed: true, offer: { approval: { status: "approved" } } });
  });
});
