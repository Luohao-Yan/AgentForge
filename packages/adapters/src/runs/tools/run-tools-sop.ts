import { SOP_ARTIFACT_COUNT_MAX, SOP_ARTIFACT_MAX, SOP_DONE_WHEN_MAX } from "@rakazo/contracts";
import { ClientError, redactSecrets } from "@rakazo/core";
import { completeSopStage } from "../../sops/sop-run.js";
import type { ToolHandlers } from "./run-tool-gate.js";

/** Stage runs report completion; every other run is never offered the tool. */
export const sopTools: ToolHandlers = {
  async complete_stage(ctx, call) {
    const { deps, run, thread, bot } = ctx;
    if (!thread.groupId) {
      return call.finish({ error: "complete_stage is only available inside a group SOP." });
    }
    const summary = redactSecrets(String(call.args.summary ?? ""), ctx.secrets).trim();
    if (!summary) return call.finish({ error: "summary is required" });
    if (summary.length > SOP_DONE_WHEN_MAX) {
      return call.finish({ error: `summary must be at most ${SOP_DONE_WHEN_MAX} characters` });
    }
    if (call.args.artifacts !== undefined && !Array.isArray(call.args.artifacts)) {
      return call.finish({ error: "artifacts must be a list of strings" });
    }
    const artifacts = (call.args.artifacts ?? []).map((artifact: unknown) =>
      typeof artifact === "string" ? redactSecrets(artifact, ctx.secrets).trim() : "",
    );
    if (artifacts.some((artifact: string) => !artifact)) {
      return call.finish({ error: "artifacts must be a list of non-empty strings" });
    }
    if (artifacts.length > SOP_ARTIFACT_COUNT_MAX) {
      return call.finish({
        error: `artifacts must contain at most ${SOP_ARTIFACT_COUNT_MAX} entries`,
      });
    }
    if (artifacts.some((artifact: string) => artifact.length > SOP_ARTIFACT_MAX)) {
      return call.finish({ error: `each artifact must be at most ${SOP_ARTIFACT_MAX} characters` });
    }
    const branchId =
      call.args.branchId === undefined ? undefined : String(call.args.branchId).trim();
    try {
      const result = await completeSopStage(deps, {
        runId: run.id,
        spaceId: run.spaceId,
        groupId: thread.groupId,
        botId: bot.id,
        summary,
        artifacts,
        branchId: branchId || undefined,
      });
      ctx.state.handedOff = true;
      return call.finish({
        ...result,
        note: "Stage recorded. End this turn without narrating it; the next stage owns the work.",
      });
    } catch (error) {
      if (error instanceof ClientError) return call.finish({ error: error.message });
      throw error;
    }
  },
};
