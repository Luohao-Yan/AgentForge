import type { ConnectorTool } from "@rakazo/adapter-kit";
import {
  SOP_ARTIFACT_COUNT_MAX,
  SOP_ARTIFACT_MAX,
  SOP_BRANCH_WHEN_MAX,
  SOP_DONE_WHEN_MAX,
} from "@rakazo/contracts";

export const COMPLETE_STAGE_TOOL = "complete_stage";

/** The one way a stage run reports its node done and chooses the outcome branch. */
export const completeStageTool: ConnectorTool = {
  name: COMPLETE_STAGE_TOOL,
  description:
    "Report this SOP node as done, with a summary, artifacts and the branch that matches the outcome. Call it once, at the end of the stage.",
  inputSchema: {
    type: "object",
    properties: {
      summary: {
        type: "string",
        minLength: 1,
        maxLength: SOP_DONE_WHEN_MAX,
        description: "What this stage produced, in a few sentences.",
      },
      artifacts: {
        type: "array",
        items: { type: "string", maxLength: SOP_ARTIFACT_MAX },
        maxItems: SOP_ARTIFACT_COUNT_MAX,
        description: "Files or links this stage produced.",
      },
      branchId: {
        type: "string",
        maxLength: SOP_BRANCH_WHEN_MAX,
        description: "Declared branch id to follow. Omit only when this node has no branches.",
      },
    },
    required: ["summary"],
    additionalProperties: false,
  },
  readOnly: false,
};
