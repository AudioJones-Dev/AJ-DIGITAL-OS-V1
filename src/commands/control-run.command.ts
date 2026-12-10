import { executeControlAction } from "../control-plane/run-registry/control-actions.js";
import type { ControlAction, RunControlState } from "../control-plane/run-registry/run-control-types.js";

export interface ControlRunCommandInput {
  runId: string;
  action: string;
  by?: string;
  reason?: string;
  approvalGranted?: boolean;
  approvalId?: string;
  json?: boolean;
}

export interface ControlRunCommandResult {
  ok: boolean;
  newState?: RunControlState;
  requiresApproval?: boolean;
  error?: string;
}

export class ControlRunCommand {
  async run(input: ControlRunCommandInput): Promise<ControlRunCommandResult> {
    try {
      if (input.approvalGranted || input.by !== undefined) {
        const error = "--approval-granted and --by cannot establish approval or actor identity; use --approval-id";
        console.error(error);
        return { ok: false, error };
      }
      const result = await executeControlAction(
        input.runId,
        input.action as ControlAction,
        {
          agentId: "local-cli",
          permissionLevel: 2,
          environment: "local",
          performedBy: "local-cli",
          ...(input.approvalId !== undefined ? { approvalId: input.approvalId } : {}),
        },
        input.reason,
      );

      if (input.json) {
        console.log(JSON.stringify({ ok: result.success, ...result }, null, 2));
      } else if (result.success) {
        console.log(`Action '${input.action}' applied. New state: ${result.newState}`);
      } else if (result.requiresApproval) {
        console.log(`Action '${input.action}' requires approval ${result.approvalId ?? ""}. Re-run with --approval-id after approval.`);
      } else {
        console.error(`Action failed: ${result.error}`);
      }

      const out: ControlRunCommandResult = { ok: result.success };
      if (result.newState !== undefined) out.newState = result.newState;
      if (result.requiresApproval !== undefined) out.requiresApproval = result.requiresApproval;
      if (result.error !== undefined) out.error = result.error;
      return out;
    } catch (err) {
      const error = err instanceof Error ? err.message : "Unknown error";
      console.error(`Error: ${error}`);
      return { ok: false, error };
    }
  }
}
