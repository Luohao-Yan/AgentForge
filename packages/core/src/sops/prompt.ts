import type { SopDefinition, SopNode } from "@rakazo/contracts";
import { escapePromptData } from "../primitives/prompt-data.js";

export type SopStageSummary = {
  stepId: string;
  name: string;
  summary: string;
  artifacts?: readonly string[];
};

function safe(value: string): string {
  return escapePromptData(value).replaceAll("\r", "\\r").replaceAll("\n", "\\n");
}

/**
 * A stage's full model prompt and the shorter handoff message shown in the group.
 * The prompt carries the original request, completed stages, and this node's exit criteria.
 */
export function buildSopStagePrompt(input: {
  sopName: string;
  definition: SopDefinition;
  node: SopNode;
  request: string;
  history: readonly SopStageSummary[];
}): { instructions: string; prompt: string; handoffMessage: string } {
  const history = input.history.length
    ? input.history
        .map(
          (stage) =>
            `- ${safe(stage.name)} (${stage.stepId}): ${safe(stage.summary)}${
              stage.artifacts?.length
                ? ` [${stage.artifacts.map((artifact) => safe(artifact)).join(", ")}]`
                : ""
            }`,
        )
        .join("\n")
    : "(none)";
  const branches = input.node.branches.length
    ? input.node.branches
        .map(
          (branch) =>
            `- ${branch.id}: ${safe(branch.when)} -> ${safe(branch.next)}`,
        )
        .join("\n")
    : "(none; this stage ends the SOP)";
  return {
    instructions: [
      `You are executing the SOP "${safe(input.sopName)}" stage "${safe(input.node.name)}".`,
      "Complete this stage's work. Do not skip ahead or take another stage's work.",
      "When the stage is done, call complete_stage with a short summary, any artifacts, and the branch that matches the outcome.",
      "If this stage has no branches, omit branchId; the SOP ends.",
    ].join("\n"),
    prompt: [
      "The user's original request:",
      safe(input.request),
      "",
      "Completed stages:",
      history,
      "",
      "This stage:",
      safe(input.node.instruction),
      "",
      "Done when:",
      safe(input.node.doneWhen),
      "",
      "Branches:",
      branches,
    ].join("\n"),
    handoffMessage: `${safe(input.node.name)}\n${safe(input.node.instruction)}`,
  };
}
