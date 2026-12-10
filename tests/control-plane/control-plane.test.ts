import { describe, it, expect, beforeEach, vi } from "vitest";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { resolveRuntimePath } from "../../src/core/runtime-paths.js";

// ── Isolate file-system state between tests ───────────────────────────────
const TEST_STORE = resolveRuntimePath("control-runs.json");

beforeEach(() => {
  if (existsSync(TEST_STORE)) rmSync(TEST_STORE);
});

// ── Imports (dynamic to pick up fresh module state in tests) ─────────────
import {
  isValidTransition,
  createControlRun,
  getControlRun,
  updateControlState,
  updateControlStateIfCurrent,
  listControlRuns,
} from "../../src/control-plane/run-registry/run-control-store.js";

import { executeControlAction } from "../../src/control-plane/run-registry/control-actions.js";
import { defaultApprovalService } from "../../src/security/approvals/approval-service.js";
import type { ControlActionContext } from "../../src/control-plane/run-registry/control-context.js";
import { logAuditEvent, getAuditEvents } from "../../src/control-plane/run-registry/run-audit-log.js";

import {
  VALID_TRANSITIONS,
  APPROVAL_REQUIRED_ACTIONS,
} from "../../src/control-plane/run-registry/run-control-types.js";

import { evaluateMAP, filterMAPCompliant, getMAPStats } from "../../src/attribution/map-validator.js";
import type { AttributionEvent } from "../../src/attribution/attribution-types.js";

async function executeWithApprovedReceipt(
  runId: string,
  action: Parameters<typeof executeControlAction>[1],
  actor: string,
  reason?: string,
) {
  const pending = await executeControlAction(runId, action, actor, reason);
  expect(pending.requiresApproval).toBe(true);
  expect(pending.approvalId).toBeTruthy();
  await defaultApprovalService.approvePendingRequest({
    approvalId: pending.approvalId!,
    actorId: "test-operator",
    channel: "manual",
  });
  return executeControlAction(runId, action, actor, reason, pending.approvalId);
}

// ── State machine: isValidTransition ─────────────────────────────────────
describe("isValidTransition", () => {
  it("allows valid queued → planning", () => {
    expect(isValidTransition("queued", "planning")).toBe(true);
  });

  it("allows valid queued → cancelled", () => {
    expect(isValidTransition("queued", "cancelled")).toBe(true);
  });

  it("allows running → completed", () => {
    expect(isValidTransition("running", "completed")).toBe(true);
  });

  it("allows failed → queued (retry)", () => {
    expect(isValidTransition("failed", "queued")).toBe(true);
  });

  it("blocks terminal state completed → running", () => {
    expect(isValidTransition("completed", "running")).toBe(false);
  });

  it("blocks terminal state cancelled → running", () => {
    expect(isValidTransition("cancelled", "running")).toBe(false);
  });

  it("blocks invalid pair planning → completed", () => {
    expect(isValidTransition("planning", "completed")).toBe(false);
  });

  it("all states have VALID_TRANSITIONS entry", () => {
    const states = Object.keys(VALID_TRANSITIONS);
    expect(states.length).toBeGreaterThan(0);
    for (const s of states) {
      expect(Array.isArray(VALID_TRANSITIONS[s as keyof typeof VALID_TRANSITIONS])).toBe(true);
    }
  });
});

// ── Run store ─────────────────────────────────────────────────────────────
describe("run control store", () => {
  it("creates and retrieves a run", () => {
    const run = createControlRun("test-run-1", "publisher-agent");
    expect(run.runId).toBe("test-run-1");
    expect(run.controlState).toBe("queued");
    const found = getControlRun("test-run-1");
    expect(found).toBeDefined();
    expect(found?.controlState).toBe("queued");
  });

  it("returns undefined for unknown run", () => {
    expect(getControlRun("no-such-run")).toBeUndefined();
  });

  it("updates state", () => {
    createControlRun("test-run-2", "publisher-agent");
    const updated = updateControlState("test-run-2", "planning");
    expect(updated.controlState).toBe("planning");
    expect(updated.previousState).toBe("queued");
  });

  it("listControlRuns returns most recent first", () => {
    createControlRun("oldest-run", "agent-a");
    createControlRun("newest-run", "agent-b");
    const list = listControlRuns({ limit: 5 });
    expect(list[0]?.runId).toBe("newest-run");
  });

  it("listControlRuns filters by state", () => {
    createControlRun("run-q", "agent-a");
    createControlRun("run-f", "agent-b");
    updateControlState("run-f", "planning");
    updateControlState("run-f", "running");
    updateControlState("run-f", "failed");
    const failed = listControlRuns({ state: "failed" });
    expect(failed.every((r) => r.controlState === "failed")).toBe(true);
  });
});

// ── executeControlAction ──────────────────────────────────────────────────
describe("executeControlAction", () => {
  it("inspect returns current state with no transition", async () => {
    createControlRun("inspect-run", "publisher-agent");
    const result = await executeControlAction("inspect-run", "inspect", "tester");
    expect(result.success).toBe(true);
    expect(result.newState).toBe("queued");
  });

  it("approve transitions waiting_for_approval → running", async () => {
    createControlRun("approve-run", "publisher-agent");
    updateControlState("approve-run", "planning");
    updateControlState("approve-run", "waiting_for_approval");
    const result = await executeWithApprovedReceipt("approve-run", "approve", "admin");
    expect(result.success).toBe(true);
    expect(result.newState).toBe("running");
  });

  it("reject transitions waiting_for_approval → failed", async () => {
    createControlRun("reject-run", "publisher-agent");
    updateControlState("reject-run", "planning");
    updateControlState("reject-run", "waiting_for_approval");
    const result = await executeWithApprovedReceipt("reject-run", "reject", "admin", "policy violation");
    expect(result.success).toBe(true);
    expect(result.newState).toBe("failed");
  });

  it("cancel transitions running → cancelled with approval", async () => {
    createControlRun("cancel-run", "publisher-agent");
    updateControlState("cancel-run", "planning");
    updateControlState("cancel-run", "running");
    const result = await executeWithApprovedReceipt("cancel-run", "cancel", "admin", "user request");
    expect(result.success).toBe(true);
    expect(result.newState).toBe("cancelled");
  });

  it("rerun transitions failed → queued with approval", async () => {
    createControlRun("rerun-run", "publisher-agent");
    updateControlState("rerun-run", "planning");
    updateControlState("rerun-run", "running");
    updateControlState("rerun-run", "failed");
    const result = await executeWithApprovedReceipt("rerun-run", "rerun", "admin");
    expect(result.success).toBe(true);
    expect(result.newState).toBe("queued");
  });

  it("APPROVAL_REQUIRED_ACTIONS return requiresApproval without grant", async () => {
    createControlRun("no-approval-run", "publisher-agent");
    for (const action of APPROVAL_REQUIRED_ACTIONS) {
      const result = await executeControlAction("no-approval-run", action, "user");
      expect(result.requiresApproval).toBe(true);
      expect(result.success).toBe(false);
    }
  });

  it("returns error for unknown run", async () => {
    const result = await executeControlAction("ghost-run", "approve", "admin");
    expect(result.success).toBe(false);
    expect(result.error).toContain("ghost-run");
  });

  it("returns error for invalid state transition", async () => {
    createControlRun("terminal-run", "publisher-agent");
    updateControlState("terminal-run", "planning");
    updateControlState("terminal-run", "running");
    updateControlState("terminal-run", "completed");
    const result = await executeWithApprovedReceipt("terminal-run", "approve", "admin");
    expect(result.success).toBe(false);
    expect(result.error).toContain("Cannot transition");
  });
});

// ── Audit log ─────────────────────────────────────────────────────────────
describe("audit log", () => {
  it("writes and retrieves an event", () => {
    const event = logAuditEvent({
      runId: "audit-run-1",
      agentId: "publisher-agent",
      action: "approve",
      fromState: "waiting_for_approval",
      toState: "running",
      performedBy: "test-user",
    });
    expect(event.eventId).toBeTruthy();
    expect(event.timestamp).toBeTruthy();

    const events = getAuditEvents("audit-run-1");
    expect(events.some((e) => e.eventId === event.eventId)).toBe(true);
  });

  it("filters by runId", () => {
    logAuditEvent({
      runId: "run-alpha",
      agentId: "a",
      action: "inspect",
      fromState: "queued",
      toState: "queued",
      performedBy: "user",
    });
    logAuditEvent({
      runId: "run-beta",
      agentId: "b",
      action: "inspect",
      fromState: "queued",
      toState: "queued",
      performedBy: "user",
    });
    const alphaEvents = getAuditEvents("run-alpha");
    expect(alphaEvents.every((e) => e.runId === "run-alpha")).toBe(true);
  });

  it("generates unique eventIds", () => {
    const e1 = logAuditEvent({ runId: "r1", agentId: "a", action: "inspect", fromState: "queued", toState: "queued", performedBy: "u" });
    const e2 = logAuditEvent({ runId: "r1", agentId: "a", action: "inspect", fromState: "queued", toState: "queued", performedBy: "u" });
    expect(e1.eventId).not.toBe(e2.eventId);
  });
});

// ── MAP validator ─────────────────────────────────────────────────────────
function makeEvent(overrides: Partial<AttributionEvent>): AttributionEvent {
  return {
    eventId: "evt-1",
    eventType: "content_published",
    runId: "run-1",
    agentId: "agent-1",
    channel: "seo",
    contentType: "blog_post",
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

describe("MAP validator", () => {
  it("marks fully compliant event as mapCompliant=true", () => {
    const event = makeEvent({});
    const score = evaluateMAP(event);
    expect(score.meaningful).toBe(true);
    expect(score.actionable).toBe(true);
    expect(score.profitable).toBe(true);
    expect(score.mapCompliant).toBe(true);
  });

  it("non-meaningful: eventType=run_created", () => {
    const score = evaluateMAP(makeEvent({ eventType: "run_created" }));
    expect(score.meaningful).toBe(false);
    expect(score.mapCompliant).toBe(false);
  });

  it("non-meaningful: channel=unknown", () => {
    const score = evaluateMAP(makeEvent({ channel: "unknown" }));
    expect(score.meaningful).toBe(false);
    expect(score.mapCompliant).toBe(false);
  });

  it("non-actionable: no contentType or contentId", () => {
    const event = makeEvent({});
    delete (event as Partial<AttributionEvent>).contentType;
    const score = evaluateMAP(event);
    expect(score.actionable).toBe(false);
    expect(score.mapCompliant).toBe(false);
  });

  it("non-profitable: channel=social", () => {
    const score = evaluateMAP(makeEvent({ channel: "social" }));
    expect(score.profitable).toBe(false);
    expect(score.mapCompliant).toBe(false);
  });

  it("filterMAPCompliant returns only compliant events", () => {
    const events = [
      makeEvent({ eventId: "e1", channel: "seo", eventType: "content_published", contentType: "article" }),
      makeEvent({ eventId: "e2", channel: "social", eventType: "run_created" }),
      makeEvent({ eventId: "e3", channel: "blog", eventType: "run_completed", contentId: "c-123" }),
    ];
    const compliant = filterMAPCompliant(events);
    expect(compliant.every((e) => {
      const s = evaluateMAP(e);
      return s.mapCompliant;
    })).toBe(true);
    expect(compliant.length).toBeLessThan(events.length);
  });

  it("getMAPStats formula: compliant/total = complianceRate %", () => {
    const events = [
      makeEvent({ eventId: "a", channel: "seo", eventType: "content_published", contentType: "post" }),
      makeEvent({ eventId: "b", channel: "social", eventType: "run_created" }),
      makeEvent({ eventId: "c", channel: "aeo", eventType: "run_completed", contentType: "video" }),
      makeEvent({ eventId: "d", channel: "email", eventType: "run_failed" }),
    ];
    const stats = getMAPStats(events);
    expect(stats.total).toBe(4);
    expect(stats.compliant + stats.nonCompliant).toBe(4);
    expect(stats.complianceRate).toBe(Math.round((stats.compliant / 4) * 1000) / 10);
  });

  it("getMAPStats handles empty array", () => {
    const stats = getMAPStats([]);
    expect(stats.total).toBe(0);
    expect(stats.complianceRate).toBe(0);
  });
});

// ── Enforcement integration ───────────────────────────────────────────────
describe("enforcement integration", () => {
  it("control action blocked on invalid state transition", async () => {
    createControlRun("enf-invalid-run", "publisher-agent");
    updateControlState("enf-invalid-run", "planning");
    updateControlState("enf-invalid-run", "running");
    updateControlState("enf-invalid-run", "completed");
    // completed is a terminal state — approve (→ running) must be rejected
    const result = await executeWithApprovedReceipt("enf-invalid-run", "approve", "admin");
    expect(result.success).toBe(false);
    expect(result.error).toContain("Cannot transition");
  });

  it("control action requires approval if high risk, non-system actor", async () => {
    createControlRun("enf-hirisk-run", "publisher-agent");
    updateControlState("enf-hirisk-run", "planning");
    updateControlState("enf-hirisk-run", "running");
    // escalate is in APPROVAL_REQUIRED_ACTIONS; non-system actor must get requiresApproval
    const result = await executeControlAction("enf-hirisk-run", "escalate", "user-actor");
    expect(result.success).toBe(false);
    expect(result.requiresApproval).toBe(true);
    expect(result.approvalId).toBeTruthy();
  });

  it("control action blocked if tenantId missing in production environment", async () => {
    createControlRun("enf-tenant-run", "publisher-agent");
    updateControlState("enf-tenant-run", "planning");
    updateControlState("enf-tenant-run", "running");
    // system actor so approval gate is bypassed; medium risk in production without tenantId → block
    const ctx: ControlActionContext = {
      agentId: "agent-x",
      permissionLevel: 3,
      environment: "production",
      performedBy: "system",
    };
    const result = await executeControlAction("enf-tenant-run", "pause", ctx);
    expect(result.success).toBe(false);
    expect(result.error).toContain("tenantId required");
  });

  it("legacy grant and system actor cannot bypass approval", async () => {
    createControlRun("enf-sys-run", "publisher-agent");
    updateControlState("enf-sys-run", "planning");
    updateControlState("enf-sys-run", "running");
    updateControlState("enf-sys-run", "failed");
    const legacy = await executeControlAction("enf-sys-run", "rerun", "admin", undefined, true);
    expect(legacy.success).toBe(false);
    expect(legacy.blocked).toBe(true);
    const system = await executeControlAction("enf-sys-run", "rerun", "system");
    expect(system.success).toBe(false);
    expect(system.requiresApproval).toBe(true);
    expect(getControlRun("enf-sys-run")?.controlState).toBe("failed");
  });

  it("rejects an approved receipt for a different action or changed run revision", async () => {
    createControlRun("receipt-target-run", "publisher-agent");
    updateControlState("receipt-target-run", "planning");
    updateControlState("receipt-target-run", "running");
    updateControlState("receipt-target-run", "failed");
    const pending = await executeControlAction("receipt-target-run", "rerun", "admin");
    await defaultApprovalService.approvePendingRequest({
      approvalId: pending.approvalId!, actorId: "test-operator", channel: "manual",
    });
    const wrongAction = await executeControlAction("receipt-target-run", "cancel", "admin", undefined, pending.approvalId);
    expect(wrongAction.blocked).toBe(true);

    vi.advanceTimersByTime(1);
    updateControlState("receipt-target-run", "failed");
    const staleTarget = await executeControlAction("receipt-target-run", "rerun", "admin", undefined, pending.approvalId);
    expect(staleTarget.blocked).toBe(true);
    expect(getControlRun("receipt-target-run")?.controlState).toBe("failed");
  });

  it("rejects an expired or wrong-tenant approval receipt", async () => {
    createControlRun("receipt-tenant-run", "publisher-agent");
    updateControlState("receipt-tenant-run", "planning");
    updateControlState("receipt-tenant-run", "running");
    updateControlState("receipt-tenant-run", "failed", { tenantId: "tenant-a" });
    const ctx: ControlActionContext = {
      agentId: "hermes-status-api", permissionLevel: 2, environment: "local",
      performedBy: "hermes-status-api", tenantId: "tenant-a",
    };
    const pending = await executeControlAction("receipt-tenant-run", "rerun", ctx);
    await defaultApprovalService.approvePendingRequest({
      approvalId: pending.approvalId!, actorId: "test-operator", channel: "manual",
    });
    const wrongTenant = await executeControlAction("receipt-tenant-run", "rerun", {
      ...ctx, tenantId: "tenant-b", approvalId: pending.approvalId,
    });
    expect(wrongTenant.blocked).toBe(true);
    vi.advanceTimersByTime(25 * 60 * 60 * 1000);
    const expired = await executeControlAction("receipt-tenant-run", "rerun", {
      ...ctx, approvalId: pending.approvalId,
    });
    expect(expired.blocked).toBe(true);
  });

  it("rejects a tenant receipt when the target run belongs to another tenant", async () => {
    createControlRun("other-tenant-run", "publisher-agent");
    updateControlState("other-tenant-run", "planning");
    updateControlState("other-tenant-run", "running");
    updateControlState("other-tenant-run", "failed", { tenantId: "tenant-b" });
    const ctx: ControlActionContext = {
      agentId: "hermes-status-api", permissionLevel: 2, environment: "local",
      performedBy: "hermes-status-api", tenantId: "tenant-a",
    };
    const mismatched = await executeControlAction("other-tenant-run", "rerun", ctx);
    expect(mismatched.blocked).toBe(true);
    expect(mismatched.approvalId).toBeUndefined();
    expect(getControlRun("other-tenant-run")?.controlState).toBe("failed");

    const missingTenant = await executeControlAction("other-tenant-run", "rerun", {
      ...ctx, tenantId: undefined,
    });
    expect(missingTenant.blocked).toBe(true);
  });

  it("rechecks approval status after enforcement before changing the run", async () => {
    createControlRun("receipt-revoked-run", "publisher-agent");
    updateControlState("receipt-revoked-run", "planning");
    updateControlState("receipt-revoked-run", "running");
    updateControlState("receipt-revoked-run", "failed");
    const pending = await executeControlAction("receipt-revoked-run", "rerun", "admin");
    await defaultApprovalService.approvePendingRequest({
      approvalId: pending.approvalId!, actorId: "test-operator", channel: "manual",
    });

    const getApproval = defaultApprovalService.getApprovalById.bind(defaultApprovalService);
    let reads = 0;
    const spy = vi.spyOn(defaultApprovalService, "getApprovalById").mockImplementation(async (id) => {
      reads += 1;
      if (reads === 2) {
        await defaultApprovalService.cancelApproval({
          approvalId: id, actorId: "test-operator", channel: "manual",
        });
      }
      return getApproval(id);
    });
    try {
      const result = await executeControlAction("receipt-revoked-run", "rerun", "admin", undefined, pending.approvalId);
      expect(result.blocked).toBe(true);
      expect(result.error).toContain("Approval receipt changed");
      expect(reads).toBe(2);
      expect(getControlRun("receipt-revoked-run")?.controlState).toBe("failed");
    } finally {
      spy.mockRestore();
    }
  });

  it("consumes a receipt once when concurrent callers target the same run revision", async () => {
    createControlRun("receipt-once-run", "publisher-agent");
    updateControlState("receipt-once-run", "planning");
    updateControlState("receipt-once-run", "running");
    updateControlState("receipt-once-run", "failed");
    const pending = await executeControlAction("receipt-once-run", "rerun", "admin", "retry approved case");
    await defaultApprovalService.approvePendingRequest({
      approvalId: pending.approvalId!, actorId: "test-operator", channel: "manual",
    });

    const results = await Promise.all([
      executeControlAction("receipt-once-run", "rerun", "admin", "retry approved case", pending.approvalId),
      executeControlAction("receipt-once-run", "rerun", "admin", "retry approved case", pending.approvalId),
    ]);
    expect(results.filter((result) => result.success)).toHaveLength(1);
    expect(results.filter((result) => result.blocked)).toHaveLength(1);
    expect(getControlRun("receipt-once-run")?.controlState).toBe("queued");
    expect(getControlRun("receipt-once-run")?.metadata?.["lastControlApprovalId"]).toBe(pending.approvalId);
  });

  it("rejects a receipt when the execution reason differs from the approved reason", async () => {
    createControlRun("receipt-reason-run", "publisher-agent");
    updateControlState("receipt-reason-run", "planning");
    updateControlState("receipt-reason-run", "running");
    updateControlState("receipt-reason-run", "failed");
    const pending = await executeControlAction("receipt-reason-run", "rerun", "admin", "reviewed retry");
    await defaultApprovalService.approvePendingRequest({
      approvalId: pending.approvalId!, actorId: "test-operator", channel: "manual",
    });
    const changed = await executeControlAction("receipt-reason-run", "rerun", "admin", "different retry", pending.approvalId);
    expect(changed.blocked).toBe(true);
    expect(getControlRun("receipt-reason-run")?.controlState).toBe("failed");
  });

  it("preserves tenant ownership and increments revisions across direct state updates", () => {
    createControlRun("revision-run", "publisher-agent");
    const bound = updateControlState("revision-run", "planning", { tenantId: "tenant-a" });
    const later = updateControlState("revision-run", "running");
    expect(later.revision).toBe((bound.revision ?? 0) + 1);
    expect(later.metadata?.["tenantId"]).toBe("tenant-a");
  });

  it("rejects a duplicate run identity", () => {
    createControlRun("duplicate-run", "publisher-agent");
    expect(() => createControlRun("duplicate-run", "other-agent")).toThrow("Run already exists");
    expect(listControlRuns().filter((record) => record.runId === "duplicate-run")).toHaveLength(1);
  });

  it("refuses a state transition when a concurrent writer advanced the run revision", () => {
    createControlRun("stale-revision-run", "publisher-agent");
    const expected = updateControlState("stale-revision-run", "planning");
    updateControlState("stale-revision-run", "running");
    const result = updateControlStateIfCurrent(
      "stale-revision-run", expected, "cancelled", { lastControlApprovalId: "approved-on-old-revision" }, () => true,
    );
    expect(result.status).toBe("stale_run");
    expect(getControlRun("stale-revision-run")?.controlState).toBe("running");
  });

  it("audit log records decision=block on invalid state transition", async () => {
    createControlRun("enf-audit-run", "publisher-agent");
    updateControlState("enf-audit-run", "planning");
    updateControlState("enf-audit-run", "running");
    updateControlState("enf-audit-run", "completed");
    await executeWithApprovedReceipt("enf-audit-run", "approve", "admin");
    const events = getAuditEvents("enf-audit-run");
    const blocked = events.find((e) => e.action === "approve" && e.decision === "block");
    expect(blocked).toBeDefined();
    expect(blocked?.decision).toBe("block");
  });

  it("MAP attribution emitted after successful control action — never throws", async () => {
    createControlRun("enf-map-run", "publisher-agent");
    updateControlState("enf-map-run", "planning");
    updateControlState("enf-map-run", "waiting_for_approval");
    // Every state-changing action now needs a receipt, including approve.
    const result = await executeWithApprovedReceipt("enf-map-run", "approve", "admin");
    // attribution is fire-and-forget; verify it never throws and action succeeds
    expect(result.success).toBe(true);
    expect(result.newState).toBe("running");
  });
});
