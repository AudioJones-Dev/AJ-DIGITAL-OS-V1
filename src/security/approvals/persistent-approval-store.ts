import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { withApprovalRunLock, writeJsonAtomicSync } from "./approval-run-lock.js";
import type { ApprovalStore } from "./approval-store.js";
import type { ApprovalRequest, ApprovalState } from "./approval-types.js";

export const APPROVALS_STORE_PATH_ENV = "AJ_APPROVALS_STORE_PATH";

function defaultApprovalsPath(): string {
  const override = process.env[APPROVALS_STORE_PATH_ENV]?.trim();
  if (override !== undefined && override.length > 0) return path.resolve(override);
  return path.resolve("data", "security", "approvals.json");
}

type ApprovalsData = Record<string, ApprovalRequest>;

function mayChangeStatus(current: ApprovalRequest, next: ApprovalState): boolean {
  if (current.status === next) return true;
  if (current.status === "pending") {
    const expiry = Date.parse(current.expiresAt);
    if (next === "approved" && (!Number.isFinite(expiry) || expiry <= Date.now())) return false;
    return next === "approved" || next === "denied" || next === "expired" || next === "cancelled";
  }
  return current.status === "approved" && (next === "cancelled" || next === "expired");
}

export class PersistentApprovalStore implements ApprovalStore {
  constructor(private readonly explicitPath?: string) {}

  private get filePath(): string {
    return this.explicitPath ?? defaultApprovalsPath();
  }

  private loadFresh(tolerateCorruption: boolean): ApprovalsData | null {
    if (!existsSync(this.filePath)) return {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath, "utf-8"));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Approval store must contain a JSON object");
      }
      return parsed as ApprovalsData;
    } catch (error) {
      if (tolerateCorruption) return null;
      throw new Error(`Approval store cannot be updated: ${String(error)}`);
    }
  }

  /** Reads disk on every call so another worker's revocation is visible. */
  getByIdSync(approvalId: string): ApprovalRequest | null {
    return this.loadFresh(true)?.[approvalId] ?? null;
  }

  async getById(approvalId: string): Promise<ApprovalRequest | null> {
    return this.getByIdSync(approvalId);
  }

  async save(request: ApprovalRequest): Promise<void> {
    withApprovalRunLock(() => {
      const data = this.loadFresh(false)!;
      const current = data[request.approvalId];
      if (current) {
        if (!mayChangeStatus(current, request.status)) {
          throw new Error("Approval status changed before update");
        }
        if (current.status === request.status && JSON.stringify(current) !== JSON.stringify(request)) {
          throw new Error("Approval revision changed before update");
        }
      }
      data[request.approvalId] = request;
      writeJsonAtomicSync(this.filePath, data);
    });
  }

  async updateStatus(approvalId: string, status: ApprovalState): Promise<ApprovalRequest | null> {
    return withApprovalRunLock(() => {
      const data = this.loadFresh(false)!;
      const existing = data[approvalId];
      if (!existing) return null;
      if (!mayChangeStatus(existing, status)) throw new Error("Approval status changed before update");
      if (existing.status === status) return existing;
      const updated: ApprovalRequest = { ...existing, status };
      data[approvalId] = updated;
      writeJsonAtomicSync(this.filePath, data);
      return updated;
    });
  }

  async list(): Promise<ApprovalRequest[]> {
    return Object.values(this.loadFresh(true) ?? {});
  }

  async listByStatus(status: ApprovalState): Promise<ApprovalRequest[]> {
    return (await this.list()).filter((item) => item.status === status);
  }
}
