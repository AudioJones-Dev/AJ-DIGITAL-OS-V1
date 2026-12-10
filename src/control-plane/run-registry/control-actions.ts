import {
  executeWithEnforcement,
  EnforcementBlockedError,
} from "../../security/permissions/enforced-execution.js";
import { defaultApprovalService } from "../../security/approvals/approval-service.js";
import type { ApprovalRequest } from "../../security/approvals/approval-types.js";
import { emitEvent } from "../../attribution/attribution-tracker.js";
import { appendSystemEvent } from "../../core/events/event-ledger.js";
import { incrementMetric } from "../../core/observability/metrics-store.js";

import type { ControlAction, ControlRunRecord, RunControlState } from "./run-control-types.js";
import { ACTION_RISK } from "./run-control-types.js";
import { getControlRun, updateControlStateIfCurrent, isValidTransition } from "./run-control-store.js";
import { logAuditEvent } from "./run-audit-log.js";
import type { ControlActionContext } from "./control-context.js";
import { defaultContext } from "./control-context.js";

export type { ControlActionContext };

export type ControlActionReceiptContext = ControlActionContext & { approvalId?: string };

export interface ControlActionResult {
  success: boolean;
  newState?: RunControlState;
  error?: string;
  requiresApproval?: boolean;
  approvalId?: string;
  blocked?: boolean;
}

const ACTION_TRANSITIONS: Partial<Record<ControlAction, RunControlState>> = {
  rerun: "queued",
  pause: "waiting_for_approval",
  resume: "running",
  cancel: "cancelled",
  approve: "running",
  reject: "failed",
  escalate: "escalated",
};

function riskToActionCategory(risk: "low" | "medium" | "high") {
  if (risk === "high") return "COMMAND_RESTRICTED" as const;
  if (risk === "medium") return "COMMAND_CAUTION" as const;
  return "COMMAND_SAFE" as const;
}

function mapRiskToApprovalRisk(risk: "low" | "medium" | "high") {
  return risk === "high" ? ("high" as const) : risk === "medium" ? ("medium" as const) : ("low" as const);
}

function approvalTarget(record: ControlRunRecord): string {
  return JSON.stringify([
    "control-run",
    record.runId,
    record.agentId,
    record.revision ?? 0,
    record.createdAt,
    record.controlState,
    record.previousState ?? null,
    record.updatedAt,
    record.metadata?.["lastControlApprovalId"] ?? null,
  ]);
}

function approvalReason(action: ControlAction, runId: string, reason?: string): string {
  return `Control plane action '${action}' on run ${runId}${reason ? `: ${reason}` : ""}`;
}

function receiptMatches(
  receipt: ApprovalRequest | null,
  target: string,
  runId: string,
  action: ControlAction,
  ctx: ControlActionReceiptContext,
  risk: "low" | "medium" | "high",
  reason?: string,
): receipt is ApprovalRequest {
  return receipt !== null
    && receipt.status === "approved"
    && Boolean(receipt.approvedBy)
    && Number.isFinite(Date.parse(receipt.expiresAt))
    && Date.parse(receipt.expiresAt) > Date.now()
    && receipt.target === target
    && receipt.command === action
    && receipt.clientId === (ctx.tenantId ?? null)
    && receipt.environment === ctx.environment
    && receipt.requestedByAgentId === ctx.agentId
    && receipt.permissionLevel === ctx.permissionLevel
    && receipt.actionCategory === riskToActionCategory(risk)
    && receipt.risk === mapRiskToApprovalRisk(risk)
    && receipt.reason === approvalReason(action, runId, reason);
}

/**
 * Primary entry point — all control actions MUST go through here.
 * Enforces: state validity → tenant check → security enforcement → approval gate → execution → audit → attribution
 *
 * Legacy approvalGranted is accepted only to reject it; an approved,
 * target-bound receipt is required for every state-changing control action.
 */
export async function executeControlAction(
  runId: string,
  action: ControlAction,
  contextOrPerformedBy: ControlActionReceiptContext | string,
  reason?: string,
  legacyApprovalOrId?: boolean | string,
): Promise<ControlActionResult> {
  if (legacyApprovalOrId === true) {
    return { success: false, blocked: true, error: "approvalGranted is not an approval receipt" };
  }
  const ctx: ControlActionReceiptContext =
    typeof contextOrPerformedBy === "string"
      ? {
          ...defaultContext(contextOrPerformedBy),
          ...(typeof legacyApprovalOrId === "string" ? { approvalId: legacyApprovalOrId } : {}),
        }
      : contextOrPerformedBy;

  const { agentId, permissionLevel, tenantId, environment, performedBy } = ctx;
  const risk = ACTION_RISK[action];

  // 1. Look up run
  const record = getControlRun(runId);
  if (!record) {
    return { success: false, error: `Run not found: ${runId}` };
  }

  // A caller-supplied tenant must match the tenant already bound to the run.
  // Never assign ownership to an unbound run during an approval request.
  const runTenantId = record.metadata?.["tenantId"];
  if ((runTenantId !== undefined || tenantId !== undefined)
    && (typeof runTenantId !== "string" || runTenantId !== tenantId)) {
    return { success: false, blocked: true, error: "Run tenant does not match control actor" };
  }

  // 2. Tenant gate — require tenantId for medium/high risk in non-local environments
  if (risk !== "low" && !tenantId && environment !== "local" && environment !== "dev") {
    logAuditEvent({
      runId, agentId, action,
      fromState: record.controlState, toState: record.controlState,
      performedBy, decision: "block", risk,
      ...(tenantId !== undefined ? { tenantId } : {}),
      enforcementResult: "tenantId required",
    });
    recordControlDecision({
      runId, action, fromState: record.controlState, toState: record.controlState,
      decision: "block", agentId, performedBy, environment,
      reason: "missing_tenant_id",
    });
    return { success: false, error: `tenantId required for ${risk} actions` };
  }

  // 3. Every state-changing action requires a receipt bound to this run revision.
  // The caller's performedBy string, including "system", never grants approval.
  const target = approvalTarget(record);
  let approvedReceipt: ApprovalRequest | null = null;
  if (action !== "inspect" && ctx.approvalId !== undefined) {
    const candidate = await defaultApprovalService.getApprovalById(ctx.approvalId);
    if (!receiptMatches(candidate, target, runId, action, ctx, risk, reason)) {
      return { success: false, blocked: true, error: "Approval receipt is invalid for this control action" };
    }
    approvedReceipt = candidate;
  }
  if (action !== "inspect" && approvedReceipt === null) {
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const approvalReq = await defaultApprovalService.createApprovalRequest({
      approvalType: "mcp_privileged_tool_call",
      requestedByAgentId: agentId,
      permissionLevel,
      actionCategory: riskToActionCategory(risk),
      risk: mapRiskToApprovalRisk(risk),
      reason: approvalReason(action, runId, reason),
      expiresAt,
      target,
      command: action,
      ...(tenantId !== undefined ? { clientId: tenantId } : {}),
      environment: environment,
    });

    logAuditEvent({
      runId, agentId, action,
      fromState: record.controlState, toState: record.controlState,
      performedBy, decision: "approval_required", risk,
      ...(tenantId !== undefined ? { tenantId } : {}),
      approvalId: approvalReq.approvalId,
    });
    recordControlDecision({
      runId, action, fromState: record.controlState, toState: record.controlState,
      decision: "approval_required", agentId, performedBy,
      ...(tenantId !== undefined ? { tenantId } : {}),
      environment,
    });

    return { success: false, requiresApproval: true, approvalId: approvalReq.approvalId };
  }

  // 4. State transition validation (fast-fail before enforcement)
  if (action !== "inspect") {
    const targetState = ACTION_TRANSITIONS[action];
    if (!targetState) {
      return { success: false, error: `Unknown action: ${action}` };
    }
    if (!isValidTransition(record.controlState, targetState)) {
      logAuditEvent({
        runId, agentId, action,
        fromState: record.controlState, toState: record.controlState,
        performedBy, decision: "block", risk,
        enforcementResult: `Cannot transition: ${record.controlState} → ${targetState}`,
      });
      recordControlDecision({
        runId, action, fromState: record.controlState, toState: record.controlState,
        decision: "block", agentId, performedBy,
        ...(tenantId !== undefined ? { tenantId } : {}),
        environment,
        reason: "invalid_transition",
      });
      return {
        success: false,
        error: `Cannot transition from '${record.controlState}' to '${targetState}' via '${action}'`,
      };
    }
  }

  // 5. Security enforcement via executeWithEnforcement
  const enforcementRequest = {
    agentId,
    actionType: action === "inspect" ? "read" : "control_plane_action",
    command: action,
    target: runId,
    ...(tenantId !== undefined ? { clientId: tenantId } : {}),
  };

  const enforcementContext = {
    permissionLevel,
    environment: environment,
    ...(approvedReceipt !== null ? {
      approval: { approved: true, expiresAt: approvedReceipt.expiresAt },
      approvalId: approvedReceipt.approvalId,
    } : {}),
  };

  try {
    const enforcementResult = await executeWithEnforcement(
      enforcementRequest,
      enforcementContext,
      async () => {
        // This runs only when enforcement allows
        return { allowed: true };
      },
    );

    if (enforcementResult.status === "approval_required") {
      return {
        success: false,
        requiresApproval: true,
        ...(enforcementResult.enforcement.approvalId !== undefined
          ? { approvalId: enforcementResult.enforcement.approvalId }
          : {}),
      };
    }
  } catch (err) {
    if (err instanceof EnforcementBlockedError) {
      logAuditEvent({
        runId, agentId, action,
        fromState: record.controlState, toState: record.controlState,
        performedBy, decision: "block", risk,
        ...(tenantId !== undefined ? { tenantId } : {}),
        enforcementResult: err.message,
      });
      recordControlDecision({
        runId, action, fromState: record.controlState, toState: record.controlState,
        decision: "block", agentId, performedBy,
        ...(tenantId !== undefined ? { tenantId } : {}),
        environment,
        reason: "enforcement_blocked",
      });
      return { success: false, blocked: true, error: `enforcement blocked: ${err.message}` };
    }
    throw err;
  }

  // 6. Execute the action
  if (action === "inspect") {
    logAuditEvent({
      runId, agentId, action,
      fromState: record.controlState, toState: record.controlState,
      performedBy, decision: "allow", risk,
      ...(tenantId !== undefined ? { tenantId } : {}),
    });
    recordControlDecision({
      runId, action, fromState: record.controlState, toState: record.controlState,
      decision: "allow", agentId, performedBy,
      ...(tenantId !== undefined ? { tenantId } : {}),
      environment,
    });
    emitAttributionEvent(runId, action, record.controlState, record.controlState, agentId, true);
    return { success: true, newState: record.controlState };
  }

  const targetState = ACTION_TRANSITIONS[action]!;
  if (approvedReceipt !== null) {
    const currentReceipt = await defaultApprovalService.getApprovalById(approvedReceipt.approvalId);
    if (!receiptMatches(currentReceipt, target, runId, action, ctx, risk, reason)) {
      return { success: false, blocked: true, error: "Approval receipt changed before control action" };
    }
  }
  const currentRecord = getControlRun(runId);
  if (!currentRecord || approvalTarget(currentRecord) !== target) {
    return { success: false, blocked: true, error: "Run changed while approval was checked" };
  }
  const meta: Record<string, unknown> = {};
  if (reason !== undefined) meta["reason"] = reason;
  if (action === "approve") meta["approvedBy"] = performedBy;
  if (action === "cancel") meta["cancelledBy"] = performedBy;
  if (tenantId !== undefined) meta["tenantId"] = tenantId;
  if (approvedReceipt !== null) meta["lastControlApprovalId"] = approvedReceipt.approvalId;

  const committed = updateControlStateIfCurrent(runId, currentRecord, targetState, meta, () =>
    approvedReceipt !== null
    && receiptMatches(
      defaultApprovalService.getApprovalByIdSync(approvedReceipt.approvalId),
      target, runId, action, ctx, risk, reason,
    ),
  );
  if (committed.status !== "updated") {
    return {
      success: false,
      blocked: true,
      error: committed.status === "stale_run"
        ? "Run changed while approval was checked"
        : "Approval receipt changed before control action",
    };
  }
  const updated = committed.record;

  logAuditEvent({
    runId, agentId, action,
    fromState: record.controlState, toState: targetState,
    performedBy, decision: "allow", risk,
    ...(tenantId !== undefined ? { tenantId } : {}),
    ...(approvedReceipt !== null ? { approvalId: approvedReceipt.approvalId } : {}),
    ...(Object.keys(meta).length > 0 ? { metadata: meta } : {}),
  });

  recordControlDecision({
    runId, action, fromState: record.controlState, toState: targetState,
    decision: "allow", agentId, performedBy,
    ...(tenantId !== undefined ? { tenantId } : {}),
    environment,
    ...(reason !== undefined ? { reason } : {}),
  });

  emitAttributionEvent(runId, action, record.controlState, targetState, agentId, true);

  return { success: true, newState: updated.controlState };
}

/** Emit attribution event after control action — never throws */
function emitAttributionEvent(
  runId: string,
  action: string,
  fromState: RunControlState,
  toState: RunControlState,
  agentId: string,
  success: boolean,
): void {
  try {
    void emitEvent({
      eventType: success ? "run_completed" : "run_failed",
      runId,
      agentId,
      channel: "unknown",
      metadata: { controlAction: action, fromState, toState },
    });
  } catch {
    // attribution must never break control flow
  }
}

/** Operating Core integration — record metric + system event for each decision. */
export function recordControlDecision(args: {
  runId: string;
  action: ControlAction;
  fromState: RunControlState;
  toState: RunControlState;
  decision: "allow" | "block" | "approval_required";
  agentId: string;
  performedBy: string;
  tenantId?: string;
  environment: "local" | "dev" | "staging" | "production";
  reason?: string;
}): void {
  try {
    if (args.decision === "allow") incrementMetric("policy_allow_count");
    else if (args.decision === "block") incrementMetric("policy_block_count");
    else incrementMetric("approval_required_count");

    if (args.fromState !== args.toState) {
      incrementMetric("state_transition_count");
    }

    appendSystemEvent({
      eventType: `control_${args.action}_${args.decision}`,
      category: args.fromState !== args.toState ? "state" : "policy",
      runId: args.runId,
      ...(args.tenantId !== undefined ? { tenantId: args.tenantId } : {}),
      actorId: args.performedBy,
      actorType: "system",
      environment: args.environment,
      payload: {
        action: args.action,
        agentId: args.agentId,
        fromState: args.fromState,
        toState: args.toState,
        decision: args.decision,
        ...(args.reason !== undefined ? { reason: args.reason } : {}),
      },
    });
  } catch {
    // Operating Core hooks must never break control flow.
  }
}
