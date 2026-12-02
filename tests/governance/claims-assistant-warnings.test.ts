import { beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantCommand } from "../../src/commands/assistant.command.js";
import { AssistantStartCommand } from "../../src/commands/assistant-start.command.js";
import { AssistantShellCommand } from "../../src/commands/assistant-shell.command.js";
import { WebShellService } from "../../src/ui/web-shell-service.js";
import { DeliverableRecorder } from "../../src/services/runtime/deliverable-recorder.js";
import type { AssistantRuntimeResult } from "../../src/services/runtime/assistant-runtime.js";
import type { DeliverableRecord } from "../../src/types/deliverable.types.js";
import { resolveRuntimePath } from "../../src/core/runtime-paths.js";

const warning = "legal:warn:double your (money|income|revenue)";
beforeEach(() => { vi.spyOn(console, "log").mockImplementation(() => undefined); });
function assistant(): AssistantRuntimeResult {
  return { ok: true, task: "Draft copy", clientId: "c1", mode: "operational", execution: "orchestrated",
    executionPolicy: { sideEffectsAllowed: true, deliverablePersistenceAllowed: true },
    brandContext: { resolution: "synthetic", outputDirectories: {}, contentRules: [], voice: {} },
    workflowMatch: { taskType: "authority_blog", workflowId: "w1" }, skillMatch: { allowedTools: [] },
    route: { provider: "synthetic", model: "synthetic", reason: "test" },
    orchestration: { runId: "r1", workflowId: "w1", approvalRequired: true, approvalStatus: "pending", status: "pending_approval" },
    promptMetadata: {}, warnings: ["existing-warning"], errors: [] } as unknown as AssistantRuntimeResult;
}
function recorder(ok = true) {
  let saved: DeliverableRecord;
  const store = { save: vi.fn(async (record: DeliverableRecord) => { saved = record; return record; }) };
  const submission = vi.fn(async () => ({ ok, action: "submit_for_approval", deliverable: { ...saved, status: "pending_approval" },
    warnings: [warning, warning], errors: ok ? [] : ["claims_check_unavailable"] }));
  const root = resolveRuntimePath("warning-fixture");
  const output = { resolve: vi.fn(async () => ({ source: "fallback", brandRoot: root, drafts: root, pending: root,
    approved: root, published: root })), ensureDirectories: vi.fn(async () => undefined) };
  const index = { indexDeliverable: vi.fn(async () => undefined) };
  // Real recorder executes; only file-backed dependencies and lifecycle result are synthetic.
  const real = new DeliverableRecorder(store as never, output as never, { submitForApproval: submission } as never, index as never);
  return { real, submission };
}
function commandDeps(result: AssistantRuntimeResult, real: DeliverableRecorder) {
  return [{ run: vi.fn(async () => ({ ok: true, warnings: ["readiness-warning"], errors: [] })) },
    { run: vi.fn(async () => result) }, { record: vi.fn(async () => undefined) },
    { recordExchange: vi.fn(async () => undefined) }, real] as const;
}
describe("claims warnings through assistant callers", () => {
  it.each([true, false])("recorder preserves submission warnings once, including failure=%s", async ok => {
    const h = recorder(ok); const result = assistant();
    await h.real.recordAssistantResult({ assistant: result, sourceCommand: "assistant", autoSubmitForApproval: true });
    expect(result.warnings.filter(w => w === warning)).toHaveLength(1);
    expect(result.warnings).toContain("existing-warning");
    if (!ok) expect(result.warnings).toContain("claims_check_unavailable");
  });
  it.each([true, false])("ordinary assistant exposes warning in returned and rendered output, json=%s", async json => {
    const h = recorder(); const result = assistant(); const deps = commandDeps(result, h.real);
    const command = new AssistantCommand(deps[1] as never, deps[2] as never, deps[3] as never, h.real);
    const output = await command.run({ task: "Draft copy", autoSubmitForApproval: true, json });
    expect(output.warnings).toContain(warning);
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).toContain(warning);
    expect(h.submission).toHaveBeenCalledOnce();
  });
  it.each([true, false])("assistant-start refreshes copied warning aggregation, json=%s", async json => {
    const h = recorder(); const result = assistant(); const deps = commandDeps(result, h.real);
    const command = new AssistantStartCommand(deps[0] as never, deps[1] as never, deps[2] as never, deps[3] as never, h.real);
    const output = await command.run({ task: "Draft copy", autoSubmitForApproval: true, json });
    expect(output.warnings).toEqual(["readiness-warning", "existing-warning", warning]);
    expect(output.assistant!.warnings.filter(w => w === warning)).toHaveLength(1);
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).toContain(warning);
    expect(h.submission).toHaveBeenCalledOnce();
  });
  it("shell turn retains the shared assistant warning array after recording", async () => {
    const h = recorder(); const result = assistant(); const deps = commandDeps(result, h.real);
    const command = new AssistantShellCommand(deps[0] as never, deps[1] as never, deps[2] as never, deps[3] as never, h.real);
    // Execute one real shell turn without stdin, a server, or an interactive terminal.
    const turn = await (command as unknown as { executeTurn: (...args: unknown[]) => Promise<{ warnings: string[] }> }).executeTurn({ autoSubmitForApproval: true }, "operational", "s1", undefined, 1, "Draft copy", {});
    expect(turn.warnings).toContain(warning); expect(h.submission).toHaveBeenCalledOnce();
  });
  it("web-shell response retains warnings from the real recorder", async () => {
    const h = recorder(); const result = assistant(); const deps = commandDeps(result, h.real);
    const service = new WebShellService(deps[0] as never, deps[1] as never, deps[2] as never, deps[3] as never, h.real);
    const response = await service.runAssistant({ task: "Draft copy", autoSubmitForApproval: true });
    expect(response.warnings).toContain(warning); expect(h.submission).toHaveBeenCalledOnce();
  });
});
