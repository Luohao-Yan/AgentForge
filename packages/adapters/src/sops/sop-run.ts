import { sopStepTimeoutJob } from "@rakazo/adapter-kit";
import type { SopRun } from "@rakazo/contracts";
import { ClientError, sopNodeById, sopNodeIsHuman } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { clearEndedRunState, lockSpaceGroup, THREAD_LOCK_TRANSACTION_OPTIONS } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { createStageRunInTransaction } from "../bots/group-handoff.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { sopDefinitionOf, sopRunDto } from "./sop-dto.js";
import type { Actor, SopRunDeps } from "./sop-run-shared.js";
import {
  ACTIVE_RUN_STATUSES,
  assertDefinitionForGroup,
  eventBotId,
  humanStageNotice,
  loadRunForActor,
  loadStartGroup,
  postSopNotice,
  stagePrompt,
  stageTimeoutAt,
} from "./sop-run-shared.js";

export async function startSopRun(
  deps: SopRunDeps,
  actor: Actor,
  input: { sopId: string; groupId: string; message: string },
): Promise<SopRun> {
  const sop = await deps.prisma.sop.findFirst({
    where: { id: input.sopId, spaceId: actor.spaceId, status: { not: "archived" } },
  });
  if (!sop) throw new ClientError("NOT_FOUND", "SOP not found.");
  if (sop.groupId && sop.groupId !== input.groupId) {
    throw new ClientError("BAD_REQUEST", "This SOP belongs to another group.");
  }
  const definition = sopDefinitionOf(sop.definition, sop.id);
  const group = await loadStartGroup(deps.prisma, actor, input.groupId);
  assertDefinitionForGroup(definition, group.members);
  const start = sopNodeById(definition, definition.start);
  if (!start) throw new ClientError("BAD_REQUEST", "The SOP start node is missing.");
  const botId = eventBotId(group);

  const committed = await deps.prisma.$transaction(async (tx) => {
    await lockSpaceGroup(tx, actor, group.id);
    const locked = await loadStartGroup(tx, actor, group.id);
    assertDefinitionForGroup(definition, locked.members);
    const now = new Date();
    const sopRun = await tx.sopRun.create({
      data: {
        sopId: sop.id,
        spaceId: actor.spaceId,
        groupId: group.id,
        threadId: group.threadId,
        userId: actor.userId,
        status: sopNodeIsHuman(start) ? "waiting_human" : "running",
        currentStepId: start.id,
        definition: definition as Prisma.InputJsonValue,
        path: [start.id],
        context: { request: input.message },
        startedAt: now,
      },
    });
    const stepInput = { request: input.message };
    if (sopNodeIsHuman(start)) {
      await tx.sopStepRun.create({
        data: {
          sopRunId: sopRun.id,
          stepId: start.id,
          botId: null,
          status: "waiting_human",
          startedAt: now,
          input: stepInput,
        },
      });
      const notice = await postSopNotice(tx, {
        spaceId: actor.spaceId,
        threadId: group.threadId,
        botId,
        sopRunId: sopRun.id,
        stepId: start.id,
        status: "waiting_human",
        text: humanStageNotice(start),
      });
      return {
        sopRunId: sopRun.id,
        runId: null,
        eventSeq: notice.event.seq,
        stepRunId: null,
        timeoutAt: null,
      };
    }
    const stage = stagePrompt(sop.name, definition, start, input.message, []);
    const created = await createStageRunInTransaction(tx, {
      spaceId: actor.spaceId,
      userId: actor.userId,
      groupId: group.id,
      threadId: group.threadId,
      targetBotId: start.ownerBotId,
      prompt: stage.prompt,
      body: {
        kind: "notice",
        botId: start.ownerBotId,
        text: stage.handoffMessage,
        event: {
          type: "sop.step",
          payload: { sopRunId: sopRun.id, stepId: start.id, status: "running" },
        },
      },
      deliveryKey: `sop-stage:${sopRun.id}:${start.id}`,
    });
    if ("error" in created) throw new ClientError("CONFLICT", created.error);
    const stepRun = await tx.sopStepRun.create({
      data: {
        sopRunId: sopRun.id,
        stepId: start.id,
        botId: start.ownerBotId,
        runId: created.runId,
        status: "running",
        startedAt: now,
        input: { ...stepInput, prompt: stage.prompt },
      },
    });
    return {
      sopRunId: sopRun.id,
      runId: created.runId,
      eventSeq: created.eventSeq,
      stepRunId: stepRun.id,
      timeoutAt: stageTimeoutAt(start, now),
    };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);

  await deps.events.notify(group.threadId, committed.eventSeq);
  await deps.events.publishSpaceChange?.(actor.spaceId, "runs");
  getLogger().info("sop.stage.started", {
    "sop.run_id": committed.sopRunId,
    "sop.step_id": start.id,
    "bot.id": sopNodeIsHuman(start) ? undefined : start.ownerBotId,
    "run.id": committed.runId ?? undefined,
    "group.id": group.id,
    "sop.waiting_human": sopNodeIsHuman(start),
  });
  if (committed.runId) {
    await wakeRun(deps.jobs, committed.runId);
    if (committed.stepRunId && committed.timeoutAt) {
      await bestEffort(
        "schedule the SOP stage timeout",
        deps.jobs.enqueue(
          sopStepTimeoutJob(committed.sopRunId, start.id, committed.stepRunId, committed.timeoutAt),
        ),
      );
    }
  }
  const row = await deps.prisma.sopRun.findUniqueOrThrow({
    where: { id: committed.sopRunId },
    include: { steps: { orderBy: { startedAt: "asc" } } },
  });
  return sopRunDto(row);
}

/** Cancels the process and its active stage run. A terminal process is returned unchanged. */
export async function cancelSopRun(
  deps: SopRunDeps,
  actor: Actor,
  input: { sopRunId: string },
): Promise<SopRun> {
  const run = await loadRunForActor(deps.prisma, actor, input.sopRunId);
  if (["completed", "cancelled", "failed"].includes(run.status)) {
    return sopRunDto(run);
  }
  const activeRunIds = run.steps
    .filter((step) => !["completed", "cancelled"].includes(step.status) && step.runId)
    .map((step) => step.runId as string);
  const noticeBotId = eventBotId(run.group);

  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sop_runs WHERE id = ${run.id} FOR NO KEY UPDATE`;
    const now = new Date();
    await tx.sopStepRun.updateMany({
      where: {
        sopRunId: run.id,
        status: { notIn: ["completed", "cancelled"] },
      },
      data: { status: "cancelled", completedAt: now },
    });
    await tx.sopRun.update({
      where: { id: run.id },
      data: { status: "cancelled", completedAt: now },
    });
    await tx.run.updateMany({
      where: { id: { in: activeRunIds }, status: { in: [...ACTIVE_RUN_STATUSES] } },
      data: { status: "cancelled", completedAt: now },
    });
    await clearEndedRunState(tx, activeRunIds);
    const notice = await postSopNotice(tx, {
      spaceId: actor.spaceId,
      threadId: run.threadId,
      botId: noticeBotId,
      sopRunId: run.id,
      stepId: run.currentStepId ?? "",
      status: "cancelled",
      text: `SOP "${run.sop.name}" was cancelled.`,
    });
    return { eventSeq: notice.event.seq };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);

  await deps.events.notify(run.threadId, committed.eventSeq);
  await deps.events.publishSpaceChange?.(actor.spaceId, "runs");
  getLogger().info("sop.stage.cancelled", {
    "sop.run_id": run.id,
    "sop.step_id": run.currentStepId ?? undefined,
    "user.id": actor.userId,
  });
  return sopRunDto(await loadRunForActor(deps.prisma, actor, run.id));
}

/**
 * A stage that outlived its timeout needs a person. Nothing is retried automatically, and a stage
 * that already reported completion is left alone.
 */
export async function timeoutSopStep(
  deps: SopRunDeps,
  input: { sopRunId: string; stepId: string },
): Promise<void> {
  const run = await deps.prisma.sopRun.findUnique({
    where: { id: input.sopRunId },
    include: {
      sop: true,
      group: { include: { members: { select: { botId: true } } } },
      steps: { where: { stepId: input.stepId } },
    },
  });
  if (!run || run.status !== "running") return;
  const step = run.steps[0];
  if (!step || step.status !== "running") return;
  const noticeBotId = eventBotId(run.group);
  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sop_runs WHERE id = ${run.id} FOR NO KEY UPDATE`;
    const updated = await tx.sopStepRun.updateMany({
      where: { id: step.id, status: "running" },
      data: { status: "timed_out", completedAt: new Date() },
    });
    if (updated.count === 0) return null;
    await tx.sopRun.update({
      where: { id: run.id },
      data: { status: "waiting_human" },
    });
    return postSopNotice(tx, {
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: noticeBotId,
      sopRunId: run.id,
      stepId: step.stepId,
      status: "timed_out",
      text: `Stage "${step.stepId}" timed out. Decide whether to retry or cancel the SOP.`,
    });
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (!committed) return;
  await deps.events.notify(run.threadId, committed.event.seq);
  await deps.events.publishSpaceChange?.(run.spaceId, "runs");
  getLogger().warn("sop.stage.timed_out", {
    "sop.run_id": run.id,
    "sop.step_id": step.stepId,
    "bot.id": step.botId ?? undefined,
    "run.id": step.runId ?? undefined,
    "sop.duration_ms": Date.now() - (step.startedAt?.getTime() ?? Date.now()),
  });
}

/**
 * A run that ended without calling `complete_stage` must not hand half-finished work to the next
 * stage. Its step needs review and the process waits for a person.
 */
export async function markSopStageNeedsReview(
  deps: SopRunDeps,
  run: { id: string; spaceId: string; threadId: string; botId: string },
): Promise<void> {
  const step = await deps.prisma.sopStepRun.findUnique({
    where: { runId: run.id },
    select: { id: true, sopRunId: true, stepId: true, status: true },
  });
  if (!step || step.status !== "running") return;
  const sopRun = await deps.prisma.sopRun.findUnique({
    where: { id: step.sopRunId },
    select: { id: true, status: true, spaceId: true, threadId: true },
  });
  if (!sopRun || sopRun.status !== "running") return;
  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sop_runs WHERE id = ${sopRun.id} FOR NO KEY UPDATE`;
    const updated = await tx.sopStepRun.updateMany({
      where: { id: step.id, status: "running" },
      data: { status: "needs_review", completedAt: new Date() },
    });
    if (updated.count === 0) return null;
    await tx.sopRun.update({
      where: { id: sopRun.id },
      data: { status: "waiting_human" },
    });
    return postSopNotice(tx, {
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      sopRunId: sopRun.id,
      stepId: step.stepId,
      status: "needs_review",
      text: `Stage "${step.stepId}" ended without reporting completion. Review it before the SOP continues.`,
    });
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (!committed) return;
  await deps.events.notify(run.threadId, committed.event.seq);
  await deps.events.publishSpaceChange?.(run.spaceId, "runs");
  getLogger().warn("sop.stage.needs_review", {
    "sop.run_id": sopRun.id,
    "sop.step_id": step.stepId,
    "run.id": run.id,
    "bot.id": run.botId,
  });
}

export {
  acceptSopStep,
  approveSopStep,
  completeSopStage,
  rejectSopStep,
  retrySopStep,
} from "./sop-run-advance.js";
export type { SopRunDeps } from "./sop-run-shared.js";
