/** Claims-only publication prerequisite. Does not grant or route comms approvals. */
import { randomUUID } from "node:crypto";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { emitEvent } from "../attribution/attribution-tracker.js";
import { logAgentActionAudit } from "../security/permissions/audit-logger.js";
import type { DeliverableRecord } from "../types/deliverable.types.js";
import type { RunRecord } from "../types/run.types.js";
import { evaluateLegalCompliance, getLegalPolicy } from "./legal/legal-policy.js";

export const CLAIMS_SCAN_LIMITS = { files: 128, fileBytes: 1_048_576, totalBytes: 8_388_608, depth: 16 } as const;
const TEXT_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".json", ".csv", ".html"]);
const ASSET_TYPES = new Set(["title", "outline", "blog_draft", "cta", "seo_notes", "hook_set", "caption_set"]);
export interface ClaimsContext {
  id: string;
  runId?: string | undefined;
  deliverableId?: string | undefined;
  clientId?: string | null | undefined;
}
export interface ClaimsCheckResult {
  blocked: boolean;
  evaluated: boolean;
  reasons: string[];
  warnings: string[];
}

async function report(ctx: ClaimsContext, result: ClaimsCheckResult): Promise<ClaimsCheckResult> {
  const decision = result.blocked ? "block" : "allow";
  // Only fixed codes, policy patterns and counts: never raw/matched content or filesystem errors.
  const identity = `runId=${JSON.stringify(ctx.runId ?? null)}:deliverableId=${JSON.stringify(ctx.deliverableId ?? null)}`;
  const detail = result.reasons.length ? result.reasons.join(",") : `warnings=${result.warnings.length}`;
  try {
    await logAgentActionAudit({ agentId: "governance-claims-check", actionType: "content_claims_check",
      target: ctx.id, clientId: ctx.clientId ?? null }, randomUUID(), 3, "WRITE", decision,
    "not_required", result.blocked ? "high" : "low", `claims_check:${decision}:${identity}:${detail}`.slice(0, 500));
  } catch {
    result = { ...result, warnings: [...result.warnings, "claims_audit_unavailable"] };
  }
  try {
    await emitEvent({ eventType: result.blocked ? "governance_check_blocked"
      : result.warnings.length ? "governance_check_warned" : "governance_check_passed",
    runId: ctx.runId ?? (ctx.deliverableId ? `deliverable:${ctx.deliverableId}` : ctx.id), agentId: "governance-claims-check", channel: "unknown",
    ...(ctx.clientId ? { clientId: ctx.clientId } : {}),
    ...(ctx.deliverableId ? { contentId: ctx.deliverableId } : {}),
    metadata: { scope: "claims_only", runLinked: ctx.runId !== undefined,
      ...(ctx.runId ? { runId: ctx.runId } : {}),
      ...(ctx.deliverableId ? { deliverableId: ctx.deliverableId } : {}), evaluated: result.evaluated, blocked: result.blocked,
      patterns: result.reasons, warningCount: result.warnings.length } });
  } catch { /* Attribution availability cannot override a known block. */ }
  return result;
}

function unavailable(ctx: ClaimsContext): Promise<ClaimsCheckResult> {
  return report(ctx, { blocked: true, evaluated: false, reasons: ["claims_check_unavailable"], warnings: [] });
}

/** Uses legal patterns only; full governance would emit unrelated brand-blocked attribution. */
export async function evaluateClaims(content: string, ctx: ClaimsContext): Promise<ClaimsCheckResult> {
  try {
    if (Buffer.byteLength(content, "utf8") > CLAIMS_SCAN_LIMITS.totalBytes || content.includes("\0")) {
      return unavailable(ctx);
    }
    // Category classification/disclaimers/approval routing are a separate lifecycle contract.
    const policy = getLegalPolicy();
    if (!policy.prohibitedPatterns.length || policy.prohibitedPatterns.some(rule =>
      !["block", "warn", "flag"].includes(rule.severity))) return unavailable(ctx);
    // The shared evaluator skips invalid regexes; a publication gate must not silently skip rules.
    for (const rule of policy.prohibitedPatterns) new RegExp(rule.pattern, "i");
    const legal = evaluateLegalCompliance(content, "custom");
    const reasons = legal.violations.filter(v => v.severity === "block").map(v => `legal:${v.pattern}`);
    const warnings = legal.violations.filter(v => v.severity !== "block").map(v => `legal:${v.severity}:${v.pattern}`);
    return report(ctx, { blocked: reasons.length > 0, evaluated: true, reasons, warnings });
  } catch { return unavailable(ctx); }
}

/** All asset types written by PublisherAgent; summary is written only for transcript packages. */
export async function evaluateRunClaims(run: RunRecord, ctx: ClaimsContext = { id: run.runId, runId: run.runId, clientId: run.clientId }): Promise<ClaimsCheckResult> {
  ctx = { ...ctx, runId: run.runId };
  try {
  const result = run.workflowResult;
  if (!result || result.assets.some(asset => !ASSET_TYPES.has(asset.type) || typeof asset.value !== "string")) {
    return unavailable(ctx);
  }
  const parts = result.assets.map(asset => asset.value);
  if (run.taskType === "transcript_to_content") parts.push(result.summary);
  if (!parts.length) return unavailable(ctx);
  return evaluateClaims(parts.join("\n\n"), ctx);
  } catch { return unavailable(ctx); }
}

const within = (candidate: string, root: string): boolean => {
  const rel = path.relative(root, candidate);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`);
};

/** Complete bounded scan of every moved artifact, including unlisted children of outputPath. */
async function collectDeliverableText(deliverable: DeliverableRecord): Promise<string> {
  const rootValue = deliverable.status === "draft" ? deliverable.outputPolicy.draftsPath
    : deliverable.status === "pending_approval" ? deliverable.outputPolicy.pendingPath
      ?? path.join(path.dirname(deliverable.outputPolicy.draftsPath), "pending")
      : deliverable.status === "approved" ? deliverable.outputPolicy.approvedPath : undefined;
  const entries = [...new Set([...(deliverable.outputPath ? [deliverable.outputPath] : []), ...deliverable.outputFiles])];
  // Metadata-only non-run drafts have no hidden body. Run-backed records are handled by the lifecycle.
  if (!entries.length) return [deliverable.title, deliverable.summary].join("\n\n");
  if (!rootValue || !path.isAbsolute(rootValue)) throw new Error("untrusted root");
  const root = path.resolve(rootValue);
  const canonicalRoot = await realpath(root);
  // Reject junction/symlink roots and ancestor aliases as well as symlink children.
  for (let ancestor = root; ; ancestor = path.dirname(ancestor)) {
    if ((await lstat(ancestor)).isSymbolicLink()) throw new Error("aliased root");
    if (path.dirname(ancestor) === ancestor) break;
  }
  const seen = new Set<string>();
  const parts = [deliverable.title, deliverable.summary];
  let files = 0;
  let nodes = 0;
  let bytes = Buffer.byteLength(parts.join("\n\n"), "utf8");
  async function visit(entry: string, depth: number): Promise<void> {
    if (depth > CLAIMS_SCAN_LIMITS.depth || ++nodes > CLAIMS_SCAN_LIMITS.files * 4) throw new Error("scan limit");
    const full = path.resolve(entry);
    if (!path.isAbsolute(entry) || !within(full, root)) throw new Error("outside root");
    // Check each component, not only the final file (directory junctions can escape the root).
    let segmentPath = root;
    for (const segment of path.relative(root, full).split(path.sep).filter(Boolean)) {
      segmentPath = path.join(segmentPath, segment);
      if ((await lstat(segmentPath)).isSymbolicLink()) throw new Error("symlink");
    }
    const canonical = await realpath(full);
    if (!within(canonical, canonicalRoot)) throw new Error("outside root");
    if (seen.has(canonical)) return;
    seen.add(canonical);
    const stat = await lstat(full);
    if (stat.isDirectory()) {
      const children = await readdir(full);
      if (children.length > CLAIMS_SCAN_LIMITS.files * 4) throw new Error("directory limit");
      for (const child of children.sort()) await visit(path.join(full, child), depth + 1);
      return;
    }
    if (!stat.isFile() || !TEXT_EXTENSIONS.has(path.extname(full).toLowerCase())
      || ++files > CLAIMS_SCAN_LIMITS.files || stat.size > CLAIMS_SCAN_LIMITS.fileBytes) throw new Error("unsupported artifact");
    const handle = await open(full, "r");
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.ino !== stat.ino || before.size > CLAIMS_SCAN_LIMITS.fileBytes) throw new Error("changed file");
      const buffer = Buffer.alloc(CLAIMS_SCAN_LIMITS.fileBytes + 1);
      let size = 0;
      while (size < buffer.length) {
        const read = await handle.read(buffer, size, buffer.length - size, null);
        if (!read.bytesRead) break;
        size += read.bytesRead;
      }
      const after = await handle.stat();
      if (size > CLAIMS_SCAN_LIMITS.fileBytes || size !== before.size || after.size !== before.size
        || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error("changed file");
      bytes += size;
      if (bytes > CLAIMS_SCAN_LIMITS.totalBytes) throw new Error("total limit");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
      if (text.includes("\0")) throw new Error("binary artifact");
      parts.push(text);
    } finally { await handle.close(); }
  }
  for (const entry of entries) await visit(entry, 0);
  return parts.join("\n\n");
}

export async function evaluateDeliverableClaims(deliverable: DeliverableRecord): Promise<ClaimsCheckResult> {
  const ctx: ClaimsContext = { id: deliverable.deliverableId, deliverableId: deliverable.deliverableId,
    runId: deliverable.runId, clientId: deliverable.clientId };
  try { return await evaluateClaims(await collectDeliverableText(deliverable), ctx); }
  catch { return unavailable(ctx); }
}
