import * as z from "zod";
import { Id } from "../ids.js";

/** A stage assigned to a person instead of a bot. */
export const SOP_HUMAN_OWNER = "human";

export const SOP_NODE_MAX = 50;
export const SOP_BRANCH_MAX = 10;
export const SOP_NAME_MAX = 80;
export const SOP_NODE_NAME_MAX = 80;
export const SOP_INSTRUCTION_MAX = 8_000;
export const SOP_DONE_WHEN_MAX = 2_000;
export const SOP_ARTIFACT_MAX = 500;
export const SOP_ARTIFACT_COUNT_MAX = 50;
export const SOP_BRANCH_WHEN_MAX = 500;
export const SOP_STAGE_TIMEOUT_MIN_SECONDS = 30;
export const SOP_STAGE_TIMEOUT_MAX_SECONDS = 24 * 60 * 60;
/** How long a stage may run before a person must decide, unless the node sets its own. */
export const SOP_STAGE_TIMEOUT_DEFAULT_SECONDS = 60 * 60;

export const SopBranchSchema = z.object({
  id: z.string().min(1).max(64),
  /** What outcome this branch represents, shown to the completing node and the approver. */
  when: z.string().min(1, "Describe the outcome this branch handles.").max(SOP_BRANCH_WHEN_MAX),
  next: z.string().min(1, "Choose the next stage."),
});
export type SopBranch = z.infer<typeof SopBranchSchema>;

export const SopNodeSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1, "Give this stage a name.").max(SOP_NODE_NAME_MAX),
  /** A bot id in the group, or `human` for an approval gate. */
  ownerBotId: z.string().min(1),
  instruction: z
    .string()
    .min(1, "Describe what this stage does.")
    .max(SOP_INSTRUCTION_MAX),
  doneWhen: z.string().min(1, "Say when this stage is done.").max(SOP_DONE_WHEN_MAX),
  artifacts: z.array(z.string().max(SOP_ARTIFACT_MAX)).max(SOP_ARTIFACT_COUNT_MAX).default([]),
  /** How long this stage may run before it needs a person. */
  timeoutSeconds: z
    .number()
    .int()
    .min(SOP_STAGE_TIMEOUT_MIN_SECONDS)
    .max(SOP_STAGE_TIMEOUT_MAX_SECONDS)
    .optional(),
  branches: z.array(SopBranchSchema).max(SOP_BRANCH_MAX).default([]),
});
export type SopNode = z.infer<typeof SopNodeSchema>;

/** A bounded decision tree of prompt stages. No loops and no expression language. */
export const SopDefinitionSchema = z.object({
  start: z.string().min(1, "Choose the first stage."),
  nodes: z.array(SopNodeSchema).min(1).max(SOP_NODE_MAX),
});
export type SopDefinition = z.infer<typeof SopDefinitionSchema>;

export const SopStatusSchema = z.enum(["draft", "published", "archived"]);
export type SopStatus = z.infer<typeof SopStatusSchema>;

export const SopRunStatusSchema = z.enum([
  "running",
  "waiting_human",
  "completed",
  "cancelled",
  "failed",
]);
export type SopRunStatus = z.infer<typeof SopRunStatusSchema>;

export const SopStepStatusSchema = z.enum([
  "pending",
  "running",
  "waiting_human",
  "completed",
  "rejected",
  "needs_review",
  "timed_out",
  "cancelled",
]);
export type SopStepStatus = z.infer<typeof SopStepStatusSchema>;

export const SopSchema = z.object({
  id: Id,
  spaceId: Id,
  groupId: Id.nullable(),
  name: z.string(),
  description: z.string(),
  definition: SopDefinitionSchema,
  version: z.number().int().nonnegative(),
  status: SopStatusSchema,
  createdByUserId: Id,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Sop = z.infer<typeof SopSchema>;

export const SopStepRunSchema = z.object({
  id: Id,
  sopRunId: Id,
  stepId: z.string(),
  branchId: z.string().nullable(),
  botId: Id.nullable(),
  runId: Id.nullable(),
  status: SopStepStatusSchema,
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
});
export type SopStepRun = z.infer<typeof SopStepRunSchema>;

export const SopRunSchema = z.object({
  id: Id,
  sopId: Id,
  spaceId: Id,
  groupId: Id,
  threadId: Id,
  userId: Id,
  status: SopRunStatusSchema,
  currentStepId: z.string().nullable(),
  definition: SopDefinitionSchema,
  path: z.array(z.string()),
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  steps: z.array(SopStepRunSchema),
});
export type SopRun = z.infer<typeof SopRunSchema>;
