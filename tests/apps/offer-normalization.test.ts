import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import { createOffer, decideOfferApproval, inspectOfferApproval } from "../../src/apps/offer-engine/index.js";
import { NormalizeEntityCommand } from "../../src/commands/normalization.commands.js";
import { resolveRuntimePath } from "../../src/core/runtime-paths.js";
import { normalizeOffer } from "../../src/normalization/normalizer.js";
import { getEntity, saveEntity, NORMALIZATION_PATHS } from "../../src/normalization/normalization-store.js";
import type { NormalizedOffer } from "../../src/normalization/normalization-types.js";

const offerFile = () => NORMALIZATION_PATHS.entityFile("offer");
const terms = { title: "Round Trip Audit", type: "audit", price: 1500, currency: "USD",
  deliverables: ["assessment"], timeline: "4 weeks", createdBy: "operator", discountPercent: 20, tenantId: "roundtrip-tenant" };

beforeEach(() => {
  process.env.AJ_APPROVALS_STORE_PATH = resolveRuntimePath("offer-normalization-test", "approvals.json");
  rmSync(process.env.AJ_APPROVALS_STORE_PATH, { force: true });
  rmSync(offerFile(), { force: true });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

function legacyPayload(offer: NormalizedOffer) {
  return { entityId: offer.entityId, tenantId: offer.tenantId, title: offer.title, type: offer.type,
    price: offer.price, currency: offer.currency, deliverables: offer.deliverables,
    timeline: offer.timeline, guarantees: offer.guarantees, governanceStatus: offer.governanceStatus };
}

describe("governed offer normalization boundary", () => {
  it.each([
    { state: "pending", environment: "local" },
    { state: "denied", environment: "local" },
    { state: "pending", environment: "staging" },
    { state: "denied", environment: "staging" },
  ] as const)("rejects a $state/$environment round trip without altering the durable record", async ({ state, environment }) => {
    const created = await createOffer({ ...terms, environment });
    expect(created.ok).toBe(true);
    const input = { offerId: created.offer!.entityId, tenantId: terms.tenantId, environment };
    if (state === "denied") {
      expect((await decideOfferApproval({ ...input, decision: "deny", actorId: "reviewer" })).ok).toBe(true);
    }
    const stored = getEntity("offer", input.offerId)!;
    const before = readFileSync(offerFile(), "utf8");
    const roundTrip = await new NormalizeEntityCommand().run({ entityType: "offer", data: JSON.stringify(stored), json: true });
    expect(roundTrip.ok).toBe(false);
    expect(roundTrip.error).toContain("Offer Engine");
    expect(readFileSync(offerFile(), "utf8")).toBe(before);
    const inspected = await inspectOfferApproval(input);
    expect(inspected).toMatchObject({ ok: true, canProceed: false, offer: {
      discountPercent: 20, environment, approvalRequired: true,
      approval: { status: state, approvalId: created.approvalId },
    } });
    if (environment === "staging") {
      expect((await inspectOfferApproval({ ...input, environment: "local" })).offer).toBeUndefined();
    }
  });

  it("rejects overwrite attempts even when the caller omits all lifecycle fields", async () => {
    const created = await createOffer({ ...terms, environment: "staging" });
    const offer = created.offer!;
    const before = readFileSync(offerFile(), "utf8");
    // A padded identifier must not create a lookalike ungoverned record.
    for (const entityId of [offer.entityId, ` ${offer.entityId} `]) {
      const payload = { ...legacyPayload(offer), entityId, governanceStatus: "approved" };
      const result = await new NormalizeEntityCommand().run({ entityType: "offer", data: JSON.stringify(payload) });
      expect(result.ok).toBe(false);
      expect(readFileSync(offerFile(), "utf8")).toBe(before);
    }
  });

  it("rejects direct normalization of lifecycle metadata rather than silently dropping it", async () => {
    const created = await createOffer(terms);
    const offer = created.offer!;
    expect(() => normalizeOffer({ ...offer })).toThrow(/Offer Engine/);
    expect(getEntity("offer", offer.entityId)?.approval?.approvalId).toBe(created.approvalId);
  });

  it.each([
    { discountPercent: 0 }, { discount_percent: 20 }, { environment: "local" },
    { approvalRequired: false }, { approval_required: false }, { approval: null },
  ])("rejects lifecycle-field imports, including false/zero/null values: %j", (metadata) => {
    expect(() => normalizeOffer({ title: "Import", price: 1500, ...metadata })).toThrow(/Offer Engine/);
  });

  it("does not infer authorization from legacy or already-stripped metadata", async () => {
    const created = await createOffer(terms);
    const stripped = normalizeOffer({ ...legacyPayload(created.offer!), governanceStatus: "approved" });
    // Simulate an older corrupted record through the trusted low-level store.
    saveEntity("offer", stripped);
    const inspected = await inspectOfferApproval({ offerId: stripped.entityId, tenantId: terms.tenantId });
    expect(inspected).toMatchObject({ ok: false, canProceed: false, offer: {
      governanceStatus: "pending", approvalRequired: true, approval: { status: "unavailable" },
    } });
  });

  it("keeps ordinary legacy normalization available without granting approval", async () => {
    const result = await new NormalizeEntityCommand().run({ entityType: "offer", data: JSON.stringify({
      title: "Legacy Audit", type: "audit", price: 1500, currency: "USD", deliverables: ["report"], timeline: "4 weeks",
    }) });
    expect(result.ok).toBe(true);
    expect((await inspectOfferApproval({ offerId: result.entity!.entityId })).canProceed).toBe(false);
  });
});
