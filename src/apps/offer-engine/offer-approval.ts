import { createHash } from "node:crypto";

import { evaluateGovernance } from "../../governance/governance-engine.js";
import { getEntity, saveEntity } from "../../normalization/normalization-store.js";
import type { NormalizedOffer, OfferApprovalLink } from "../../normalization/normalization-types.js";
import { ApprovalService } from "../../security/approvals/approval-service.js";
import type { ApprovalEnvironment, ApprovalRequest } from "../../security/approvals/approval-types.js";

export interface OfferApprovalInput {
  offerId: string;
  tenantId?: string;
  environment?: ApprovalEnvironment;
}

export type OfferApprovalDecision = "request" | "approve" | "deny" | "cancel";

export interface OfferApprovalResult {
  ok: boolean;
  canProceed: boolean;
  offer?: NormalizedOffer;
  error?: string;
}

export interface OfferApprovalDependencies {
  approvals?: Pick<ApprovalService, "createApprovalRequest" | "getApprovalById" | "approvePendingRequest" | "denyPendingRequest" | "cancelApproval" | "expireApproval">;
  getOffer?: (id: string) => NormalizedOffer | undefined;
  saveOffer?: (offer: NormalizedOffer) => NormalizedOffer;
}

export function hashOfferTerms(offer: NormalizedOffer): string {
  // Fixed field order; approval/status timestamps are projections, not terms.
  return createHash("sha256").update(JSON.stringify({
    entityId: offer.entityId,
    tenantId: offer.tenantId ?? null,
    environment: offer.environment ?? "local",
    title: offer.title, type: offer.type, tier: offer.tier,
    price: offer.price, currency: offer.currency,
    discountPercent: offer.discountPercent ?? 0,
    billingCycle: offer.billingCycle ?? null,
    deliverables: offer.deliverables, timeline: offer.timeline ?? null,
    scope: offer.scope ?? null, guarantees: offer.guarantees,
  })).digest("hex");
}

function scopedOffer(input: OfferApprovalInput, deps: OfferApprovalDependencies): NormalizedOffer {
  const offer = (deps.getOffer ?? ((id) => getEntity("offer", id)))(input.offerId);
  if (!offer || offer.tenantId !== input.tenantId || (offer.environment ?? "local") !== (input.environment ?? "local")) {
    throw new Error("Offer not found in the requested tenant/environment scope.");
  }
  if ((offer.environment ?? "local") !== "local" && !offer.tenantId?.trim()) throw new Error("Non-local offer tenant is missing.");
  if (!Number.isFinite(offer.price) || offer.price <= 0
    || (offer.discountPercent !== undefined && (!Number.isFinite(offer.discountPercent) || offer.discountPercent < 0 || offer.discountPercent > 100))) {
    throw new Error("Stored offer terms are invalid.");
  }
  return offer;
}

function save(offer: NormalizedOffer, deps: OfferApprovalDependencies): NormalizedOffer {
  return (deps.saveOffer ?? ((value) => saveEntity("offer", value)))({ ...offer, updatedAt: new Date().toISOString() });
}

function governanceFor(offer: NormalizedOffer) {
  return evaluateGovernance({
    content: `${offer.title}\n\n${offer.scope ?? ""}`.trim(),
    ...(offer.tenantId !== undefined ? { tenantId: offer.tenantId } : {}),
    offer: { title: offer.title, type: offer.type, price: offer.price, currency: offer.currency,
      deliverables: offer.deliverables, guarantees: offer.guarantees,
      ...(offer.timeline !== undefined ? { timeline: offer.timeline } : {}),
      discountPercent: offer.discountPercent ?? 0 },
  });
}

function bound(approval: ApprovalRequest, offer: NormalizedOffer): boolean {
  return approval.approvalType === "offer_approval"
    && approval.target === offer.entityId
    && approval.clientId === (offer.tenantId ?? null)
    && approval.environment === (offer.environment ?? "local")
    && approval.targetHash === hashOfferTerms(offer)
    && (approval.status !== "approved" || Boolean(approval.approvedBy?.trim() && approval.approvalChannel));
}

function project(offer: NormalizedOffer, approval: ApprovalRequest, deps: OfferApprovalDependencies): OfferApprovalResult {
  const latest = (deps.getOffer ?? ((id) => getEntity("offer", id)))(offer.entityId);
  if (!latest || !bound(approval, latest)) throw new Error("Offer changed before approval projection could be saved.");
  const link: OfferApprovalLink = {
    approvalId: approval.approvalId, status: approval.status,
    targetHash: hashOfferTerms(offer), expiresAt: approval.expiresAt,
    ...(approval.approvedBy ? { approvedBy: approval.approvedBy } : {}),
  };
  const updated = save({ ...latest, approvalRequired: true, approval: link,
    governanceStatus: approval.status === "approved" ? "approved" : approval.status === "pending" ? "pending" : "rejected" }, deps);
  return { ok: true, canProceed: approval.status === "approved", offer: updated };
}

/** Reload the authoritative approval on each call; persistent stores cache per instance. */
export async function inspectOfferApproval(input: OfferApprovalInput, deps: OfferApprovalDependencies = {}): Promise<OfferApprovalResult> {
  let offer: NormalizedOffer | undefined;
  try {
    offer = scopedOffer(input, deps);
    const governance = governanceFor(offer);
    if (governance.overall === "block") {
      return { ok: false, canProceed: false, offer: save({ ...offer, governanceStatus: "rejected" }, deps), error: "Current governance blocks this offer." };
    }
    // Missing metadata is not evidence that an offer was auto-approved.
    if (offer.approvalRequired === false && !governance.requiresApproval && !offer.approval) {
      return { ok: true, canProceed: true, offer: save({ ...offer, governanceStatus: "approved" }, deps) };
    }
    const approvals = deps.approvals ?? new ApprovalService();
    let approval = offer.approval?.approvalId ? await approvals.getApprovalById(offer.approval.approvalId) : null;
    offer = scopedOffer(input, deps);
    if (!approval || !bound(approval, offer)) {
      const status = approval ? "invalid" : "unavailable";
      const updated = save({ ...offer, approvalRequired: true, governanceStatus: "pending",
        approval: { ...offer.approval, status, targetHash: hashOfferTerms(offer) } }, deps);
      return { ok: false, canProceed: false, offer: updated, error: "A matching durable offer approval is unavailable." };
    }
    // A previously granted approval also stops authorizing work at its deadline.
    if ((approval.status === "pending" || approval.status === "approved")
      && (!Number.isFinite(Date.parse(approval.expiresAt)) || Date.parse(approval.expiresAt) <= Date.now())) {
      approval = await approvals.expireApproval(approval.approvalId);
      if (!approval) throw new Error("Approval disappeared during expiry.");
    }
    return project(offer, approval, deps);
  } catch {
    return { ok: false, canProceed: false, error: "Offer approval inspection failed; no authorization granted." };
  }
}

/** Local operator workflow; no HTTP route or external delivery is introduced. */
export async function decideOfferApproval(
  input: OfferApprovalInput & { decision: OfferApprovalDecision; actorId: string },
  deps: OfferApprovalDependencies = {},
): Promise<OfferApprovalResult> {
  try {
    if (!input.actorId.trim()) throw new Error("An operator actorId is required.");
    const approvals = deps.approvals ?? new ApprovalService();
    const current = await inspectOfferApproval(input, { ...deps, approvals });
    if (input.decision === "request") {
      const offer = scopedOffer(input, deps);
      const governance = governanceFor(offer);
      if (governance.overall === "block") return current;
      if (offer.approvalRequired === false && !governance.requiresApproval && !offer.approval) return current;
      // Repeated request on an unchanged pending/approved offer is idempotent.
      if (current.ok && (offer.approval?.status === "pending" || offer.approval?.status === "approved")) return current;
      const pending = save({ ...offer, approvalRequired: true, governanceStatus: "pending",
        approval: { status: "unavailable", targetHash: hashOfferTerms(offer) } }, deps);
      const approval = await approvals.createApprovalRequest({
        approvalType: "offer_approval", requestedByAgentId: "offer-engine",
        permissionLevel: 3, actionCategory: "WRITE", risk: "high",
        reason: "Offer terms require operator approval.", target: offer.entityId,
        targetHash: hashOfferTerms(offer), clientId: offer.tenantId ?? null,
        environment: offer.environment ?? "local",
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      });
      try {
        return project(pending, approval, deps);
      } catch {
        // An unlinked request must not become a usable orphan grant.
        try { await approvals.cancelApproval({ approvalId: approval.approvalId, actorId: input.actorId, channel: "cli" }); } catch { /* inspection still fails closed without a link */ }
        throw new Error("Offer approval link could not be persisted.");
      }
    }
    if (!current.ok || !current.offer?.approval?.approvalId) return { ...current, ok: false, canProceed: false, error: current.error ?? "No linked approval request exists." };
    const approvalId = current.offer.approval.approvalId;
    const revokingGrant = input.decision === "cancel" && current.offer.approval.status === "approved";
    if (current.offer.approval.status !== "pending" && !revokingGrant) {
      return { ...current, ok: false, canProceed: false, error: "Only pending approvals can be approved/denied; request a new approval explicitly." };
    }
    const decision = { approvalId, actorId: input.actorId, channel: "cli" as const };
    if (input.decision === "approve") await approvals.approvePendingRequest(decision);
    else if (input.decision === "deny") await approvals.denyPendingRequest(decision);
    else if (input.decision === "cancel") await approvals.cancelApproval(decision);
    else throw new Error("Unknown offer approval decision.");
    return inspectOfferApproval(input, { ...deps, approvals });
  } catch {
    return { ok: false, canProceed: false, error: "Offer approval operation failed; inspect the durable state before retrying." };
  }
}
