import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolveRuntimePath } from "../../core/runtime-paths.js";
import { withApprovalRunLock, writeJsonAtomicSync } from "../../security/approvals/approval-run-lock.js";
import type { ControlRunRecord, RunControlState } from "./run-control-types.js";
import { VALID_TRANSITIONS } from "./run-control-types.js";

function storePath(): string {
  return resolveRuntimePath("control-runs.json");
}

function ensureDir(): void {
  const dir = resolveRuntimePath();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function loadRecords(): ControlRunRecord[] {
  ensureDir();
  const path = storePath();
  if (!existsSync(path)) return [];
  const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
  if (!Array.isArray(parsed)) throw new Error("Control run store must contain a JSON array");
  return parsed as ControlRunRecord[];
}

function saveRecords(records: ControlRunRecord[]): void {
  ensureDir();
  writeJsonAtomicSync(storePath(), records);
}

export function createControlRun(runId: string, agentId: string): ControlRunRecord {
  return withApprovalRunLock(() => {
    const records = loadRecords();
    if (records.some((record) => record.runId === runId)) {
      throw new Error(`Run already exists: ${runId}`);
    }
    const now = new Date().toISOString();
    const record: ControlRunRecord = {
      runId, agentId, revision: 0, controlState: "queued", createdAt: now, updatedAt: now,
    };
    records.push(record);
    saveRecords(records);
    return record;
  });
}

export function getControlRun(runId: string): ControlRunRecord | undefined {
  return loadRecords().find((r) => r.runId === runId);
}

export function updateControlState(
  runId: string,
  newState: RunControlState,
  meta?: Record<string, unknown>,
): ControlRunRecord {
  return withApprovalRunLock(() => {
    const records = loadRecords();
    const idx = records.findIndex((r) => r.runId === runId);
    if (idx === -1) throw new Error(`Run not found: ${runId}`);
    const updated = nextRecord(records[idx]!, newState, meta);
    records[idx] = updated;
    saveRecords(records);
    return updated;
  });
}

function nextRecord(record: ControlRunRecord, newState: RunControlState, meta?: Record<string, unknown>): ControlRunRecord {
  return {
    ...record,
    revision: (record.revision ?? 0) + 1,
    controlState: newState,
    previousState: record.controlState,
    updatedAt: new Date().toISOString(),
    ...(meta?.["approvedBy"] !== undefined ? { approvedBy: String(meta["approvedBy"]) } : {}),
    ...(meta?.["cancelledBy"] !== undefined ? { cancelledBy: String(meta["cancelledBy"]) } : {}),
    ...(meta !== undefined ? { metadata: { ...record.metadata, ...meta } } : {}),
  };
}

export type GuardedTransitionResult =
  | { status: "updated"; record: ControlRunRecord }
  | { status: "stale_run" | "invalid_approval" };

/**
 * Checks the exact run revision and receipt under the same cross-process lock
 * used by every run mutation and persistent approval write. The receipt use
 * marker and new run revision are committed in one JSON replacement.
 */
export function updateControlStateIfCurrent(
  runId: string,
  expected: ControlRunRecord,
  newState: RunControlState,
  meta: Record<string, unknown>,
  receiptIsCurrent: () => boolean,
): GuardedTransitionResult {
  return withApprovalRunLock(() => {
    const records = loadRecords();
    const idx = records.findIndex((r) => r.runId === runId);
    const current = records[idx];
    if (!current || JSON.stringify(current) !== JSON.stringify(expected)) return { status: "stale_run" };
    if (!receiptIsCurrent()) return { status: "invalid_approval" };
    const updated = nextRecord(current, newState, meta);
    records[idx] = updated;
    saveRecords(records);
    return { status: "updated", record: updated };
  });
}

export function listControlRuns(filter?: {
  agentId?: string;
  state?: RunControlState;
  limit?: number;
}): ControlRunRecord[] {
  let records = loadRecords();
  if (filter?.agentId !== undefined) records = records.filter((r) => r.agentId === filter.agentId);
  if (filter?.state !== undefined) records = records.filter((r) => r.controlState === filter.state);
  records = records.slice().reverse();
  if (filter?.limit !== undefined) records = records.slice(0, filter.limit);
  return records;
}

export function isValidTransition(from: RunControlState, to: RunControlState): boolean {
  return VALID_TRANSITIONS[from]?.includes(to) ?? false;
}
