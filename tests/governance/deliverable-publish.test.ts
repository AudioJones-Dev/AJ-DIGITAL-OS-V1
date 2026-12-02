import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, writeFile, readFile, access } from "node:fs/promises";
import path from "node:path";
import { resolveRuntimePath } from "../../src/core/runtime-paths.js";
import { PublisherAgent } from "../../src/agents/publisher.agent.js";
import { DeliverableLifecycleService } from "../../src/services/runtime/deliverable-lifecycle.js";
import type { DeliverableStore } from "../../src/core/deliverable-store.js";
import type { RunManager } from "../../src/core/run-manager.js";
import type { DeliverableRecorder } from "../../src/services/runtime/deliverable-recorder.js";
import type { SemanticMemoryIndexer } from "../../src/memory/semantic-memory-indexer.js";
import type { OutputPathResolver, ResolvedOutputPaths } from "../../src/services/runtime/output-path-resolver.js";
import type { RunRecord } from "../../src/types/run.types.js";
import type { DeliverableRecord } from "../../src/types/deliverable.types.js";
import * as legal from "../../src/governance/legal/legal-policy.js";
import * as enforcement from "../../src/security/permissions/enforcement-engine.js";
import * as attribution from "../../src/attribution/attribution-tracker.js";
import * as audit from "../../src/security/permissions/audit-logger.js";
import * as outcomes from "../../src/services/deliverables.js";

let root: string;
let sequence = 0;
beforeEach(async () => {
  root = resolveRuntimePath("publish-claims", String(++sequence));
  await mkdir(root, { recursive: true });
  vi.spyOn(attribution, "emitEvent").mockResolvedValue(undefined as never);
  vi.spyOn(audit, "logAgentActionAudit").mockResolvedValue(undefined);
  vi.spyOn(outcomes, "syncOutcomeFromLocalStatus").mockResolvedValue(undefined as never);
  vi.spyOn(enforcement, "enforceAgentAction").mockResolvedValue({ decision: "allow", category: "WRITE", risk: "low", reason: "synthetic", auditId: "audit1" } as never);
});
function run(body: string): RunRecord {
  return { runId: "r1", clientId: "c1", workflowId: "w1", taskType: "blog_generation", status: "approved",
    approvalRequired: true, approvalStatus: "approved", revisionCount: 0, createdAt: "2025-01-01T00:00:00Z",
    updatedAt: "2025-01-01T00:00:00Z", warnings: [], errors: [], workflowResult: { workflowId: "w1", taskType: "blog_generation",
      status: "draft_complete", summary: "Overview", assets: [{ type: "blog_draft", value: body }], warnings: [] } };
}
function paths(): ResolvedOutputPaths {
  return { source: "fallback", brandRoot: root, drafts: path.join(root, "drafts"), pending: path.join(root, "pending"),
    approved: path.join(root, "approved"), published: path.join(root, "published") };
}
function resolver() {
  return { resolve: vi.fn(async () => paths()), ensureDirectories: vi.fn(async () => {
    for (const p of [paths().drafts, paths().pending, paths().approved, paths().published]) await mkdir(p, { recursive: true });
  }) };
}
function publisher(body: string) {
  const state = run(body);
  const manager = { getRun: vi.fn(async () => state), markExecuted: vi.fn(async () => ({ ...state, status: "executed" })) };
  const recorder = { recordPublishedRun: vi.fn(async () => undefined) };
  const output = resolver();
  return { manager, recorder, output, agent: new PublisherAgent(manager as unknown as RunManager,
    recorder as unknown as DeliverableRecorder, output as unknown as OutputPathResolver) };
}
async function lifecycle(status: "draft" | "approved", body: string, runBacked = false) {
  const p = paths(); const stage = status === "draft" ? p.drafts : p.approved;
  await mkdir(stage, { recursive: true });
  const f = path.join(stage, "body.md"); if (!runBacked) await writeFile(f, body);
  let state: DeliverableRecord = { deliverableId: "d1", clientId: "c1", workflowId: "w1", taskType: "blog_generation",
    deliverableType: "blog_post", status, categoryId: "content", title: "Overview", summary: "Benign metadata",
    outputPolicy: { draftsPath: p.drafts, pendingPath: p.pending, approvedPath: p.approved, publishedPath: p.published, publishTarget: "local" },
    outputFiles: runBacked ? [] : [f], ...(runBacked ? { runId: "r1" } : {}), approvalRequired: true,
    approvalPolicy: { approvalRequired: true, approvalMode: "manual_review_required", approverRoles: [], approverChannels: [] },
    createdAt: "2025-01-01T00:00:00Z", updatedAt: "2025-01-01T00:00:00Z", metadata: {} };
  const store = { getById: vi.fn(async () => state), getLatestByRunId: vi.fn(async () => state),
    transition: vi.fn(async (_id: string, _status: string, update: (record: DeliverableRecord) => DeliverableRecord) => { state = update(state); return state; }) };
  const output = resolver();
  const manager = { getRun: vi.fn(async () => run(body)) };
  const index = { indexDeliverable: vi.fn(async () => undefined) };
  const service = new DeliverableLifecycleService(store as unknown as DeliverableStore, output as unknown as OutputPathResolver,
    index as unknown as SemanticMemoryIndexer, manager as unknown as RunManager);
  return { service, store, output, manager, f, get state() { return state; } };
}
describe("publisher claims prerequisite", () => {
  it.each(["guaranteed results", "cure cancer"])("blocks actual body before directory preparation or writes: %s", async body => {
    const h = publisher(body); const result = await h.agent.publish({ runId: "r1" });
    expect(result).toMatchObject({ ok: false, filesWritten: [] });
    expect(h.output.ensureDirectories).not.toHaveBeenCalled(); expect(h.manager.markExecuted).not.toHaveBeenCalled();
    expect(enforcement.enforceAgentAction).not.toHaveBeenCalled(); expect(h.recorder.recordPublishedRun).not.toHaveBeenCalled();
    expect(vi.mocked(attribution.emitEvent).mock.calls.some(([event]) => event.eventType === "content_published")).toBe(false);
  });
  it("blocks policy failure before side effects", async () => {
    vi.spyOn(legal, "evaluateLegalCompliance").mockImplementation(() => { throw new Error("unavailable"); });
    const h = publisher("Clean body");
    expect(await h.agent.publish({ runId: "r1" })).toMatchObject({ ok: false, errors: ["claims_check: claims_check_unavailable"] });
    expect(h.output.ensureDirectories).not.toHaveBeenCalled();
  });
  it("publishes warning-only content through the existing action enforcement and returns warnings", async () => {
    const h = publisher("double your revenue"); const result = await h.agent.publish({ runId: "r1" });
    expect(result.ok).toBe(true); expect(result.warnings).toHaveLength(1);
    expect(result.filesWritten).toHaveLength(1); expect(await readFile(result.filesWritten[0]!, "utf8")).toContain("double your revenue");
    expect(enforcement.enforceAgentAction).toHaveBeenCalledTimes(2); expect(h.manager.markExecuted).toHaveBeenCalledOnce();
  });
  it("does not let a claims pass bypass write permissions", async () => {
    vi.mocked(enforcement.enforceAgentAction).mockResolvedValue({ decision: "block", category: "WRITE", risk: "high", reason: "denied", auditId: "a" } as never);
    const h = publisher("Safe body"); const result = await h.agent.publish({ runId: "r1" });
    expect(result.ok).toBe(false); expect(result.filesWritten).toEqual([]); expect(h.manager.markExecuted).not.toHaveBeenCalled();
    await expect(access(path.join(paths().published, "r1", "blog-draft.md"))).rejects.toThrow();
  });
});
describe("deliverable lifecycle claims prerequisites", () => {
  it.each(["draft", "approved"] as const)("blocks materialized %s transitions without moving artifacts", async status => {
    const h = await lifecycle(status, "guaranteed results");
    const result = status === "draft" ? await h.service.submitForApproval({ deliverableId: "d1" }) : await h.service.publishDeliverable({ deliverableId: "d1" });
    expect(result.ok).toBe(false); expect(h.store.transition).not.toHaveBeenCalled(); expect(h.output.ensureDirectories).not.toHaveBeenCalled();
    expect(await readFile(h.f, "utf8")).toBe("guaranteed results"); expect(h.state.status).toBe(status);
  });
  it.each(["draft", "approved"] as const)("preserves warnings and actually moves safe %s artifacts", async status => {
    const h = await lifecycle(status, "double your revenue");
    const result = status === "draft" ? await h.service.submitForApproval({ deliverableId: "d1" }) : await h.service.publishDeliverable({ deliverableId: "d1" });
    expect(result.ok).toBe(true); expect(result.warnings).toHaveLength(1);
    expect(await readFile(result.deliverable!.outputFiles[0]!, "utf8")).toBe("double your revenue");
    expect(h.state.status).toBe(status === "draft" ? "pending_approval" : "published");
  });
  it("blocks unreadable artifacts rather than moving them unchecked", async () => {
    const h = await lifecycle("approved", "safe"); h.state.outputFiles = [path.join(root, "approved", "missing.md")];
    expect(await h.service.publishDeliverable({ deliverableId: "d1" })).toMatchObject({ ok: false });
    expect(h.store.transition).not.toHaveBeenCalled();
  });
  it("checks run-backed draft bodies on submit, not just synthetic deliverable metadata", async () => {
    const h = await lifecycle("draft", "guaranteed results", true);
    expect(await h.service.submitForApproval({ deliverableId: "d1" })).toMatchObject({ ok: false });
    expect(h.store.transition).not.toHaveBeenCalled();
  });
  it("preserves delegated publisher warnings for an unmaterialized approved run", async () => {
    const h = await lifecycle("approved", "double your revenue", true);
    const publishedPath = path.join(paths().published, "r1");
    h.store.getLatestByRunId.mockResolvedValue({ ...h.state, status: "published", outputPath: publishedPath, outputFiles: [path.join(publishedPath, "blog-draft.md")] });
    const publish = vi.spyOn(PublisherAgent.prototype, "publish").mockResolvedValue({ ok: true, agent: "publisher", runId: "r1", status: "executed", publishedPath, filesWritten: [path.join(publishedPath, "blog-draft.md")], warnings: ["legal:warn:test"], errors: [] });
    expect(await h.service.publishDeliverable({ deliverableId: "d1" })).toMatchObject({ ok: true, warnings: ["legal:warn:test"] });
    expect(publish).toHaveBeenCalledOnce();
  });
  it.each(["throws", "missing"])("keeps completed publication successful when registry refresh %s", async failure => {
    const h = await lifecycle("approved", "double your revenue", true);
    if (failure === "throws") h.store.getLatestByRunId.mockRejectedValue(new Error("synthetic lookup failure"));
    else h.store.getLatestByRunId.mockResolvedValue(undefined as never);
    const publish = vi.spyOn(PublisherAgent.prototype, "publish").mockResolvedValue({ ok: true, agent: "publisher", runId: "r1", status: "executed", filesWritten: ["synthetic-published.md"], warnings: ["legal:warn:test"], errors: [] });
    const result = await h.service.publishDeliverable({ deliverableId: "d1" });
    expect(result).toMatchObject({ ok: true, action: "publish", warnings: ["legal:warn:test", "deliverable_registry_refresh_unavailable"], errors: [] });
    expect(result.deliverable).toBeUndefined(); expect(publish).toHaveBeenCalledOnce();
    expect(h.store.transition).not.toHaveBeenCalled();
  });
  it.each(["approved", "other-run", "other-tenant", "other-deliverable", "old-files"])("omits stale/mismatched registry refresh: %s", async mismatch => {
    const h = await lifecycle("approved", "double your revenue", true);
    const publishedPath = path.join(paths().published, "r1");
    const filesWritten = [path.join(publishedPath, "blog-draft.md")];
    const refreshed = { ...h.state, status: "published" as const, outputPath: publishedPath, outputFiles: filesWritten };
    if (mismatch === "approved") refreshed.status = "approved" as never;
    if (mismatch === "other-run") refreshed.runId = "other";
    if (mismatch === "other-tenant") refreshed.clientId = "other";
    if (mismatch === "other-deliverable") refreshed.deliverableId = "other";
    if (mismatch === "old-files") refreshed.outputFiles = ["old.md"];
    h.store.getLatestByRunId.mockResolvedValue(refreshed);
    const publish = vi.spyOn(PublisherAgent.prototype, "publish").mockResolvedValue({ ok: true, agent: "publisher", runId: "r1", status: "executed", publishedPath, filesWritten, warnings: ["legal:warn:test"], errors: [] });
    const result = await h.service.publishDeliverable({ deliverableId: "d1" });
    expect(result).toMatchObject({ ok: true, warnings: ["legal:warn:test", "deliverable_registry_refresh_unavailable"], errors: [] });
    expect(result.deliverable).toBeUndefined(); expect(publish).toHaveBeenCalledOnce();
  });
  it("retains deliverable identity through the real delegated publisher check", async () => {
    const h = await lifecycle("approved", "guaranteed results", true);
    const result = await h.service.publishDeliverable({ deliverableId: "d1" });
    expect(result.ok).toBe(false);
    expect(attribution.emitEvent).toHaveBeenCalledWith(expect.objectContaining({ runId: "r1", contentId: "d1", clientId: "c1",
      metadata: expect.objectContaining({ runId: "r1", deliverableId: "d1" }) }));
    expect(audit.logAgentActionAudit).toHaveBeenCalledWith(expect.objectContaining({ target: "d1" }), expect.any(String), 3,
      "WRITE", "block", "not_required", "high", expect.stringContaining('runId="r1":deliverableId="d1"'));
    expect(h.store.getLatestByRunId).not.toHaveBeenCalled(); expect(h.output.ensureDirectories).not.toHaveBeenCalled();
  });
  it("preserves run identity when submitting a run-backed deliverable", async () => {
    const h = await lifecycle("draft", "double your revenue", true);
    expect((await h.service.submitForApproval({ deliverableId: "d1" })).ok).toBe(true);
    expect(attribution.emitEvent).toHaveBeenCalledWith(expect.objectContaining({ runId: "r1", contentId: "d1", clientId: "c1",
      metadata: expect.objectContaining({ runId: "r1", deliverableId: "d1", runLinked: true }) }));
    expect(audit.logAgentActionAudit).toHaveBeenCalledWith(expect.objectContaining({ target: "d1", clientId: "c1" }),
      expect.any(String), 3, "WRITE", "allow", "not_required", "low", expect.stringContaining('runId="r1":deliverableId="d1"'));
  });
  it("preserves linked run identity on materialized publication", async () => {
    const h = await lifecycle("approved", "safe"); h.state.runId = "r1";
    expect((await h.service.publishDeliverable({ deliverableId: "d1" })).ok).toBe(true);
    expect(attribution.emitEvent).toHaveBeenCalledWith(expect.objectContaining({ runId: "r1", contentId: "d1", clientId: "c1" }));
  });
  it("makes linked claims discoverable through the real run attribution reader", async () => {
    vi.mocked(attribution.emitEvent).mockRestore();
    const h = await lifecycle("draft", "double your revenue", true);
    expect((await h.service.submitForApproval({ deliverableId: "d1" })).ok).toBe(true);
    expect(attribution.getEventsByRun("r1")).toContainEqual(expect.objectContaining({ agentId: "governance-claims-check",
      runId: "r1", contentId: "d1", metadata: expect.objectContaining({ deliverableId: "d1" }) }));
  });
  it("keeps delegated publication failures as failures with their warnings", async () => {
    const h = await lifecycle("approved", "double your revenue", true);
    vi.spyOn(PublisherAgent.prototype, "publish").mockResolvedValue({ ok: false, agent: "publisher", runId: "r1", status: "failed", filesWritten: [], warnings: ["legal:warn:test"], errors: ["synthetic denied"] });
    expect(await h.service.publishDeliverable({ deliverableId: "d1" })).toMatchObject({ ok: false, warnings: ["legal:warn:test"], errors: ["synthetic denied"] });
    expect(h.store.getLatestByRunId).not.toHaveBeenCalled();
  });
  it("labels an unlinked deliverable without inventing a run linkage", async () => {
    const h = await lifecycle("draft", "safe");
    expect((await h.service.submitForApproval({ deliverableId: "d1" })).ok).toBe(true);
    expect(attribution.emitEvent).toHaveBeenCalledWith(expect.objectContaining({ runId: "deliverable:d1", contentId: "d1",
      metadata: expect.objectContaining({ deliverableId: "d1", runLinked: false }) }));
  });
  it("rejects invalid lifecycle transitions before legal evaluation", async () => {
    const h = await lifecycle("approved", "safe"); const check = vi.spyOn(legal, "evaluateLegalCompliance");
    expect(await h.service.submitForApproval({ deliverableId: "d1" })).toMatchObject({ ok: false });
    expect(check).not.toHaveBeenCalled(); expect(h.store.transition).not.toHaveBeenCalled();
  });
  it("returns a structured failure when the deliverable store is unavailable", async () => {
    const h = await lifecycle("approved", "safe"); h.store.getById.mockRejectedValue(new Error("synthetic failure"));
    expect(await h.service.publishDeliverable({ deliverableId: "d1" })).toMatchObject({ ok: false });
    expect(await h.service.submitForApproval({ deliverableId: "d1" })).toMatchObject({ ok: false });
    expect(h.output.ensureDirectories).not.toHaveBeenCalled();
  });
  it.each(["draft", "approved"] as const)("rejects a run belonging to another tenant for %s", async status => {
    const h = await lifecycle(status, "safe", true);
    h.manager.getRun.mockResolvedValue({ ...run("safe"), clientId: "other-client" });
    const publish = vi.spyOn(PublisherAgent.prototype, "publish");
    const result = status === "draft" ? await h.service.submitForApproval({ deliverableId: "d1" }) : await h.service.publishDeliverable({ deliverableId: "d1" });
    expect(result.ok).toBe(false); expect(h.store.transition).not.toHaveBeenCalled(); expect(publish).not.toHaveBeenCalled();
  });
  it("does not alter the existing explicit approval transition", async () => {
    const h = await lifecycle("draft", "guaranteed results"); h.state.status = "pending_approval";
    const check = vi.spyOn(legal, "evaluateLegalCompliance");
    expect(await h.service.approveDeliverable({ deliverableId: "d1", actor: "operator" })).toMatchObject({ ok: true, deliverable: { approvedBy: "operator" } });
    expect(check).not.toHaveBeenCalled();
  });
});
