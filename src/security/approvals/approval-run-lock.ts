import { randomUUID } from "node:crypto";
import {
  closeSync, existsSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";

import { resolveRuntimePath } from "../../core/runtime-paths.js";

const waitCell = new Int32Array(new SharedArrayBuffer(4));

function pause(ms: number): void {
  Atomics.wait(waitCell, 0, 0, ms);
}

/**
 * Serializes approval changes and control-run transitions across local workers.
 * A lock left by an interrupted process fails closed and requires operator
 * reconciliation; it is never removed automatically based on age.
 */
export function withApprovalRunLock<T>(work: () => T): T {
  const lockPath = resolveRuntimePath("approval-run.lock");
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = process.hrtime.bigint() + 2_000_000_000n;
  let handle: number;
  for (;;) {
    try {
      handle = openSync(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (process.hrtime.bigint() >= deadline) {
        throw new Error("Approval/run lock is held; control action must be retried after reconciliation");
      }
      pause(10);
    }
  }
  try {
    return work();
  } finally {
    closeSync(handle);
    unlinkSync(lockPath);
  }
}

/** Writes one complete JSON revision before replacing the destination. */
export function writeJsonAtomicSync(filePath: string, data: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(data, null, 2), "utf-8");
  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        renameSync(temporary, filePath);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt === 4 || (code !== "EPERM" && code !== "EBUSY")) throw error;
        pause(20 * (attempt + 1));
      }
    }
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}
