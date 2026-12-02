import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, writeFile, symlink } from "node:fs/promises";
import path from "node:path";
import { resolveRuntimePath } from "../../src/core/runtime-paths.js";
import { evaluateClaims, evaluateDeliverableClaims, evaluateRunClaims, CLAIMS_SCAN_LIMITS } from "../../src/governance/deliverable-governance.js";
import * as legal from "../../src/governance/legal/legal-policy.js";
import * as attribution from "../../src/attribution/attribution-tracker.js";
import * as audit from "../../src/security/permissions/audit-logger.js";
import { clearPolicyCache } from "../../src/core/policy/policy-loader.js";
import type { DeliverableRecord } from "../../src/types/deliverable.types.js";
import type { RunRecord } from "../../src/types/run.types.js";

let n = 0;
let root: string;
beforeEach(async () => {
  root = resolveRuntimePath("claims", String(++n));
  await mkdir(root, { recursive: true });
  clearPolicyCache();
  vi.spyOn(audit, "logAgentActionAudit").mockResolvedValue(undefined);
  vi.spyOn(attribution, "emitEvent").mockResolvedValue(undefined as never);
});
function record(overrides: Partial<DeliverableRecord> = {}): DeliverableRecord {
  return { deliverableId: "d1", clientId: "c1", workflowId: "w1", taskType: "blog_generation",
    deliverableType: "blog_post", status: "approved", categoryId: "content", title: "Overview", summary: "Safe copy",
    outputPolicy: { draftsPath: root, approvedPath: root, publishedPath: path.join(root, "published"), publishTarget: "local" },
    outputFiles: [], approvalRequired: true,
    approvalPolicy: { approvalRequired: true, approvalMode: "manual_review_required", approverRoles: [], approverChannels: [] },
    createdAt: "2025-01-01T00:00:00Z", updatedAt: "2025-01-01T00:00:00Z", metadata: {}, ...overrides };
}
async function file(name: string, content: string | Buffer): Promise<string> {
  const f = path.join(root, name); await writeFile(f, content); return f;
}
describe("claims-only decisions", () => {
  it.each(["Clear accessibility advice", "Our game changer service"])("allows without false brand-blocked attribution: %s", async content => {
    expect(await evaluateClaims(content, { id: "r1", clientId: "c1" })).toMatchObject({ blocked: false, evaluated: true });
    expect(attribution.emitEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: "governance_check_passed", runId: "r1" }));
    expect(audit.logAgentActionAudit).toHaveBeenCalledWith(expect.anything(), expect.any(String), 3, "WRITE", "allow", "not_required", "low", expect.any(String));
  });
  it.each(["guaranteed results", "cure cancer", "100% risk-free"])("blocks legal patterns: %s", async content => {
    expect(await evaluateClaims(content, { id: "r1" })).toMatchObject({ blocked: true, evaluated: true });
  });
  it("retains warning-only policy findings and emits a scoped warning", async () => {
    const check = await evaluateClaims("You can double your revenue", { id: "r1" });
    expect(check.blocked).toBe(false); expect(check.warnings).toHaveLength(1);
    expect(attribution.emitEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: "governance_check_warned" }));
  });
  it("blocks an unevaluated policy failure without exposing its error payload", async () => {
    vi.spyOn(legal, "evaluateLegalCompliance").mockImplementation(() => { throw new Error("PRIVATE content"); });
    expect(await evaluateClaims("guaranteed results", { id: "r1" })).toMatchObject({ blocked: true, evaluated: false, reasons: ["claims_check_unavailable"] });
    expect(JSON.stringify(vi.mocked(audit.logAgentActionAudit).mock.calls)).not.toContain("PRIVATE");
  });
  it("audit and attribution failures never turn a known block into allow", async () => {
    vi.mocked(audit.logAgentActionAudit).mockRejectedValue(new Error("disk full"));
    vi.mocked(attribution.emitEvent).mockRejectedValue(new Error("offline"));
    expect(await evaluateClaims("guaranteed results PRIVATE", { id: "r1" })).toMatchObject({ blocked: true, evaluated: true, warnings: ["claims_audit_unavailable"] });
    expect(JSON.stringify(vi.mocked(audit.logAgentActionAudit).mock.calls)).not.toContain("PRIVATE");
  });
  it("does not classify task types or mint comms approvals", async () => {
    const evaluator = vi.spyOn(legal, "evaluateLegalCompliance");
    await evaluateClaims("Overview", { id: "r1" });
    expect(evaluator).toHaveBeenCalledWith("Overview", "custom");
  });
  it.each([[], [{ pattern: "[", severity: "block" }], [{ pattern: "guaranteed", severity: "unknown" }]])("rejects incomplete or invalid policy rules", async prohibitedPatterns => {
    vi.spyOn(legal, "getLegalPolicy").mockReturnValue({ restrictedCategories: [], approvalRequiredCategories: [], requiredDisclaimers: {}, prohibitedPatterns } as never);
    expect(await evaluateClaims("clean", { id: "r1" })).toMatchObject({ blocked: true, evaluated: false });
  });
});
describe("complete bounded artifact scanning", () => {
  it("scans a prohibited claim after the old 200k-character prefix", async () => {
    const f = await file("long.md", "a".repeat(210_000) + " guaranteed results");
    expect(await evaluateDeliverableClaims(record({ outputFiles: [f] }))).toMatchObject({ blocked: true, evaluated: true });
  });
  it("scans the thirteenth file and unlisted nested directory contents", async () => {
    const dir = path.join(root, "package"); await mkdir(path.join(dir, "nested"), { recursive: true });
    for (let i = 0; i < 13; i++) await writeFile(path.join(dir, `${i}.md`), "clean");
    await writeFile(path.join(dir, "nested", "body.md"), "guaranteed results");
    expect(await evaluateDeliverableClaims(record({ outputPath: dir }))).toMatchObject({ blocked: true, evaluated: true });
  });
  it("deduplicates paths without dropping warnings", async () => {
    const f = await file("warn.md", "double your revenue");
    const result = await evaluateDeliverableClaims(record({ outputPath: f, outputFiles: [f, f] }));
    expect(result).toMatchObject({ blocked: false, evaluated: true }); expect(result.warnings).toHaveLength(1);
  });
  it.each(["missing.md", "unknown.bin"])("fails closed for unavailable/unsupported files: %s", async name => {
    const f = name === "missing.md" ? path.join(root, name) : await file(name, "clean");
    expect(await evaluateDeliverableClaims(record({ outputFiles: [f] }))).toMatchObject({ blocked: true, evaluated: false });
  });
  it("rejects out-of-root metadata paths before reading", async () => {
    const f = await file("body.md", "clean");
    expect(await evaluateDeliverableClaims(record({ outputPolicy: { ...record().outputPolicy, approvedPath: path.join(root, "other") }, outputFiles: [f] }))).toMatchObject({ blocked: true, evaluated: false });
  });
  it.each([Buffer.from([0xff, 0xfe]), Buffer.from("a\0b")])("rejects invalid UTF-8 and binary data", async bytes => {
    expect(await evaluateDeliverableClaims(record({ outputFiles: [await file("body.md", bytes)] }))).toMatchObject({ blocked: true, evaluated: false });
  });
  it("rejects symlink/junction directories even when they point within the trusted root", async () => {
    const dir = path.join(root, "target"); await mkdir(dir); await writeFile(path.join(dir, "body.md"), "clean");
    const link = path.join(root, "link"); await symlink(dir, link, "junction");
    expect(await evaluateDeliverableClaims(record({ outputPath: link }))).toMatchObject({ blocked: true, evaluated: false });
  });
  it("rejects oversize multibyte input by bytes, not characters", async () => {
    const f = await file("body.md", "界".repeat(Math.ceil(CLAIMS_SCAN_LIMITS.fileBytes / 3)));
    expect(await evaluateDeliverableClaims(record({ outputFiles: [f] }))).toMatchObject({ blocked: true, evaluated: false });
  });
  it("rejects file-count overflow rather than allowing the unscanned remainder", async () => {
    const dir = path.join(root, "package"); await mkdir(dir);
    for (let i = 0; i <= CLAIMS_SCAN_LIMITS.files; i++) await writeFile(path.join(dir, `${i}.md`), "clean");
    expect(await evaluateDeliverableClaims(record({ outputPath: dir }))).toMatchObject({ blocked: true, evaluated: false });
  });
  it("rejects total-byte overflow", async () => {
    const files = [];
    for (let i = 0; i < 9; i++) files.push(await file(`${i}.md`, "a".repeat(CLAIMS_SCAN_LIMITS.fileBytes)));
    expect(await evaluateDeliverableClaims(record({ outputFiles: files }))).toMatchObject({ blocked: true, evaluated: false });
  });
  it("rejects excessive nesting", async () => {
    const dir = path.join(root, ...Array(18).fill("nested")); await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "body.md"), "clean");
    expect(await evaluateDeliverableClaims(record({ outputPath: path.join(root, "nested") }))).toMatchObject({ blocked: true, evaluated: false });
  });
  it("allows complete UTF-8 text without inventing a warning or block", async () => {
    const f = await file("body.md", "Accessible homes — 安全");
    expect(await evaluateDeliverableClaims(record({ outputPath: f }))).toMatchObject({ blocked: false, evaluated: true, warnings: [] });
  });
  it("scans transcript summaries only when they are actually published", async () => {
    const run = { runId: "r1", clientId: "c1", taskType: "blog_generation", workflowResult: {
      summary: "guaranteed results", assets: [{ type: "blog_draft", value: "Clean text" }] } } as RunRecord;
    expect(await evaluateRunClaims(run)).toMatchObject({ blocked: false });
    expect(await evaluateRunClaims({ ...run, taskType: "transcript_to_content" })).toMatchObject({ blocked: true });
    expect(await evaluateRunClaims({ ...run, workflowResult: undefined })).toMatchObject({ blocked: true, evaluated: false });
  });
});
