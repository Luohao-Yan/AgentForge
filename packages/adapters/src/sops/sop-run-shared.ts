import type { SopDefinition, SopNode } from "@rakazo/contracts";
import { SOP_STAGE_TIMEOUT_DEFAULT_SECONDS } from "@rakazo/contracts";
import {
  buildSopStagePrompt,
  ClientError,
  sopNodeById,
  sopNodeIsHuman,
  validateSopDefinition,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { appendEventInTransaction, createThreadMessageInTransaction } from "@rakazo/db";
import * as z from "zod";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { sopStepOutput } from "./sop-dto.js";

export type SopRunDeps = Pick<ExecutorDeps, "prisma" | "events" | "jobs" | "runLease">;

export type Actor = { userId: string; spaceId: string };

export const PathArray = z.array(z.string());

export const ACTIVE_RUN_STATUSES = ["queued", "running", "waiting_takeover"] as const;

export function stagePrompt(
  sopName: string,
  definition: SopDefinition,
  node: SopNode,
  request: string,
  history: Array<{ stepId: string; name: string; summary: string; artifacts?: string[] }>,
): { prompt: string; handoffMessage: string } {
  const stage = buildSopStagePrompt({ sopName, definition, node, request, history });
  return {
    prompt: [stage.instructions, stage.prompt].join("\n\n"),
    handoffMessage: stage.handoffMessage,
  };
}

export function humanStageNotice(node: SopNode): string {
  const branches = node.branches.length
    ? `\n\nChoices:\n${node.branches.map((branch) => `- ${branch.id}: ${branch.when} -> ${branch.next}`).join("\n")}`
    : "\n\nApproving finishes the process.";
  return `Approval needed: ${node.name}\n${node.instruction}\n\nDone when: ${node.doneWhen}${branches}`;
}

export async function postSopNotice(
  tx: Prisma.TransactionClient,
  input: {
    spaceId: string;
    threadId: string;
    botId: string;
    sopRunId: string;
    stepId: string;
    status: string;
    text: string;
  },
) {
  const message = await createThreadMessageInTransaction(tx, {
    threadId: input.threadId,
    role: "bot",
    blocks: [{ kind: "text", text: input.text }],
    botId: input.botId,
  });
  const event = await appendEventInTransaction(tx, {
    spaceId: input.spaceId,
    threadId: input.threadId,
    botId: input.botId,
    type: "sop.step",
    payload: {
      messageId: message.id,
      sopRunId: input.sopRunId,
      stepId: input.stepId,
      status: input.status,
    },
  });
  return { message, event };
}

export function completedHistory(
  definition: SopDefinition,
  path: readonly string[],
  steps: ReadonlyArray<{ stepId: string; status: string; output: unknown; id: string }>,
) {
  const byStep = new Map(steps.map((step) => [step.stepId, step]));
  return path.flatMap((stepId) => {
    const step = byStep.get(stepId);
    if (!step || step.status !== "completed") return [];
    const node = sopNodeById(definition, stepId);
    const output = sopStepOutput(step.output, step.id);
    if (!output.summary) return [];
    return [
      {
        stepId,
        name: node?.name ?? stepId,
        summary: output.summary,
        artifacts: output.artifacts,
      },
    ];
  });
}

export function eventBotId(group: {
  coordinatorBotId: string | null;
  members: Array<{ botId: string }>;
}): string {
  const botId = group.coordinatorBotId ?? group.members[0]?.botId;
  if (!botId) throw new ClientError("BAD_REQUEST", "Add a bot to the group first.");
  return botId;
}

export function stageTimeoutAt(node: SopNode, now: Date): Date {
  return new Date(
    now.getTime() + (node.timeoutSeconds ?? SOP_STAGE_TIMEOUT_DEFAULT_SECONDS) * 1000,
  );
}

export async function loadStartGroup(
  prisma: Prisma.TransactionClient | SopRunDeps["prisma"],
  actor: Actor,
  groupId: string,
) {
  const group = await prisma.chatGroup.findFirst({
    where: { id: groupId, spaceId: actor.spaceId, archivedAt: null },
    include: {
      thread: { select: { id: true } },
      members: {
        where: { bot: { archivedAt: null } },
        select: { botId: true },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!group?.thread) throw new ClientError("NOT_FOUND", "Group not found.");
  return { ...group, threadId: group.thread.id };
}

export function assertDefinitionForGroup(
  definition: SopDefinition,
  members: ReadonlyArray<{ botId: string }>,
): void {
  const issues = validateSopDefinition(definition, {
    allowedOwnerBotIds: new Set(members.map((member) => member.botId)),
  });
  if (issues.length === 0) return;
  throw new ClientError("BAD_REQUEST", issues.map((issue) => issue.message).join(" "));
}

export async function loadRunForActor(
  prisma: SopRunDeps["prisma"],
  actor: Actor,
  sopRunId: string,
) {
  const run = await prisma.sopRun.findFirst({
    where: { id: sopRunId, spaceId: actor.spaceId },
    include: {
      sop: true,
      group: {
        include: {
          members: {
            where: { bot: { archivedAt: null } },
            select: { botId: true },
            orderBy: { createdAt: "asc" },
          },
        },
      },
      steps: { orderBy: { startedAt: "asc" } },
    },
  });
  if (!run) throw new ClientError("NOT_FOUND", "SOP run not found.");
  return run;
}

export function currentHumanStep(
  run: Awaited<ReturnType<typeof loadRunForActor>>,
  definition: SopDefinition,
) {
  if (run.status !== "waiting_human" || !run.currentStepId) {
    throw new ClientError("CONFLICT", "This process is not waiting for a person.");
  }
  const node = sopNodeById(definition, run.currentStepId);
  if (!node || !sopNodeIsHuman(node)) {
    throw new ClientError("CONFLICT", "The current stage is not an approval gate.");
  }
  const step = run.steps.find((candidate) => candidate.stepId === node.id);
  if (!step || step.status !== "waiting_human") {
    throw new ClientError("CONFLICT", "The approval gate is no longer waiting.");
  }
  return { node, step };
}

/** A bot stage whose run ended without reporting completion; a person accepts or retries it. */
export function currentNeedsReviewStep(
  run: Awaited<ReturnType<typeof loadRunForActor>>,
  definition: SopDefinition,
) {
  if (run.status !== "waiting_human" || !run.currentStepId) {
    throw new ClientError("CONFLICT", "This process is not waiting for a person.");
  }
  const node = sopNodeById(definition, run.currentStepId);
  if (!node || sopNodeIsHuman(node)) {
    throw new ClientError("CONFLICT", "The current stage is not a bot stage.");
  }
  const step = run.steps.find((candidate) => candidate.stepId === node.id);
  if (!step || step.status !== "needs_review") {
    throw new ClientError("CONFLICT", "This stage does not need review.");
  }
  return { node, step };
}
