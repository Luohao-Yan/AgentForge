import { sopStepTimeoutJob } from "@rakazo/adapter-kit";
import type { SopRun } from "@rakazo/contracts";
import { SOP_DONE_WHEN_MAX } from "@rakazo/contracts";
import {
  ClientError,
  nextSopNode,
  sopNodeById,
  sopNodeIsHuman,
  sopPathAfterReject,
} from "@rakazo/core";
import { readJsonColumn, storedMessageBlocks, THREAD_LOCK_TRANSACTION_OPTIONS } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import {
  createStageRunInTransaction,
  handoffToGroupBotInTransaction,
} from "../bots/group-handoff.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { sopDefinitionOf, sopRunContext, sopRunDto } from "./sop-dto.js";
import type { Actor, SopRunDeps } from "./sop-run-shared.js";
import {
  completedHistory,
  currentHumanStep,
  currentNeedsReviewStep,
  eventBotId,
  humanStageNotice,
  loadRunForActor,
  PathArray,
  postSopNotice,
  stagePrompt,
  stageTimeoutAt,
} from "./sop-run-shared.js";

/**
 * A stage run reports its node done. The step, the run and the next stage commit together, and a
 * repeated call returns the result the first one wrote.
 */
export async function completeSopStage(
  deps: SopRunDeps,
  input: {
    runId: string;
    spaceId: string;
    groupId: string;
    botId: string;
    summary: string;
    artifacts: string[];
    branchId?: string;
  },
): Promise<{ ok: true; status: "completed" | "waiting_human"; nextStepId?: string }> {
  const step = await deps.prisma.sopStepRun.findUnique({
    where: { runId: input.runId },
    include: {
      sopRun: {
        include: {
          sop: true,
          group: { include: { members: true } },
          steps: { orderBy: { startedAt: "asc" } },
        },
      },
    },
  });
  if (
    !step ||
    step.sopRun.spaceId !== input.spaceId ||
    step.sopRun.groupId !== input.groupId ||
    step.botId !== input.botId
  ) {
    return Promise.reject(new ClientError("FORBIDDEN", "This run is not a stage of that SOP."));
  }
  const definition = sopDefinitionOf(step.sopRun.definition, step.sopRun.id, "sop_runs");
  const node = sopNodeById(definition, step.stepId);
  if (!node) return Promise.reject(new ClientError("CONFLICT", "The stage is missing."));
  const path = readJsonColumn(
    PathArray,
    step.sopRun.path,
    { table: "sop_runs", column: "path", id: step.sopRun.id },
    { fallback: [] },
  );
  if (step.status === "completed") {
    const stored = nextSopNode(definition, node.id, step.branchId ?? undefined);
    return {
      ok: true,
      status:
        stored.ok && stored.node && sopNodeIsHuman(stored.node) ? "waiting_human" : "completed",
      nextStepId: stored.ok ? stored.node?.id : undefined,
    };
  }
  const next = nextSopNode(definition, node.id, input.branchId);
  if (!next.ok) return Promise.reject(new ClientError("BAD_REQUEST", next.message));
  if (step.status !== "running") {
    return Promise.reject(
      new ClientError("CONFLICT", "Only a running stage can report completion."),
    );
  }
  const group = step.sopRun.group;
  const noticeBotId = eventBotId(group);

  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sop_runs WHERE id = ${step.sopRunId} FOR NO KEY UPDATE`;
    const current = await tx.sopStepRun.findUnique({
      where: { id: step.id },
      select: { status: true, runId: true },
    });
    if (current?.status === "completed") {
      return {
        status: next.node && sopNodeIsHuman(next.node) ? "waiting_human" : "completed",
        nextStepId: next.node?.id,
        runId: null,
        eventSeq: 0,
        stepRunId: null,
        timeoutAt: null,
      } as const;
    }
    if (current?.status !== "running") {
      throw new ClientError("CONFLICT", "Only a running stage can report completion.");
    }
    const now = new Date();
    await tx.sopStepRun.update({
      where: { id: step.id },
      data: {
        status: "completed",
        branchId: input.branchId ?? null,
        completedAt: now,
        output: { summary: input.summary, artifacts: input.artifacts },
      },
    });
    if (!next.node) {
      await tx.sopRun.update({
        where: { id: step.sopRunId },
        data: { status: "completed", completedAt: now },
      });
      const notice = await postSopNotice(tx, {
        spaceId: input.spaceId,
        threadId: step.sopRun.threadId,
        botId: noticeBotId,
        sopRunId: step.sopRunId,
        stepId: node.id,
        status: "completed",
        text: `SOP "${step.sopRun.sop.name}" is complete.`,
      });
      return {
        status: "completed",
        nextStepId: undefined,
        runId: null,
        eventSeq: notice.event.seq,
        stepRunId: null,
        timeoutAt: null,
      } as const;
    }
    const nextPath = [...path, next.node.id];
    if (sopNodeIsHuman(next.node)) {
      await tx.sopRun.update({
        where: { id: step.sopRunId },
        data: { status: "waiting_human", currentStepId: next.node.id, path: nextPath },
      });
      await tx.sopStepRun.create({
        data: {
          sopRunId: step.sopRunId,
          stepId: next.node.id,
          botId: null,
          status: "waiting_human",
          startedAt: now,
          input: { request: sopRunContext(step.sopRun.context, step.sopRun.id).request },
        },
      });
      const notice = await postSopNotice(tx, {
        spaceId: input.spaceId,
        threadId: step.sopRun.threadId,
        botId: noticeBotId,
        sopRunId: step.sopRunId,
        stepId: next.node.id,
        status: "waiting_human",
        text: humanStageNotice(next.node),
      });
      return {
        status: "waiting_human",
        nextStepId: next.node.id,
        runId: null,
        eventSeq: notice.event.seq,
        stepRunId: null,
        timeoutAt: null,
      } as const;
    }
    const stage = stagePrompt(
      step.sopRun.sop.name,
      definition,
      next.node,
      sopRunContext(step.sopRun.context, step.sopRun.id).request,
      completedHistory(definition, path, step.sopRun.steps),
    );
    const handoff = await handoffToGroupBotInTransaction(
      tx,
      deps,
      {
        id: input.runId,
        spaceId: input.spaceId,
        threadId: step.sopRun.threadId,
        botId: input.botId,
        userId: step.sopRun.userId,
      },
      input.groupId,
      {
        bot_id: next.node.ownerBotId,
        message: stage.handoffMessage,
        prompt: stage.prompt,
        allowSelf: true,
      },
    );
    if ("error" in handoff) {
      throw new ClientError("CONFLICT", handoff.error ?? "The stage could not advance.");
    }
    await tx.sopRun.update({
      where: { id: step.sopRunId },
      data: { status: "running", currentStepId: next.node.id, path: nextPath },
    });
    const nextStepRun = await tx.sopStepRun.create({
      data: {
        sopRunId: step.sopRunId,
        stepId: next.node.id,
        botId: next.node.ownerBotId,
        runId: handoff.runId,
        status: "running",
        startedAt: now,
        input: {
          request: sopRunContext(step.sopRun.context, step.sopRun.id).request,
          prompt: stage.prompt,
        },
      },
    });
    return {
      status: "completed" as const,
      nextStepId: next.node.id,
      runId: handoff.runId,
      eventSeq: handoff.eventSeq,
      stepRunId: nextStepRun.id,
      timeoutAt: stageTimeoutAt(next.node, now),
    };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);

  if (committed.eventSeq) await deps.events.notify(step.sopRun.threadId, committed.eventSeq);
  await deps.events.publishSpaceChange?.(input.spaceId, "runs");
  getLogger().info("sop.stage.completed", {
    "sop.run_id": step.sopRunId,
    "sop.step_id": node.id,
    "bot.id": input.botId,
    "run.id": input.runId,
    "sop.branch_id": input.branchId,
    "sop.next_step_id": committed.nextStepId,
    "sop.duration_ms": Date.now() - (step.startedAt?.getTime() ?? Date.now()),
  });
  if (committed.runId) {
    await wakeRun(deps.jobs, committed.runId);
    if (committed.stepRunId && committed.timeoutAt) {
      await bestEffort(
        "schedule the SOP stage timeout",
        deps.jobs.enqueue(
          sopStepTimeoutJob(
            step.sopRunId,
            committed.nextStepId ?? "",
            committed.stepRunId,
            committed.timeoutAt,
          ),
        ),
      );
    }
  }
  return { ok: true, status: committed.status, nextStepId: committed.nextStepId };
}

export async function approveSopStep(
  deps: SopRunDeps,
  actor: Actor,
  input: { sopRunId: string; branchId?: string },
): Promise<SopRun> {
  const run = await loadRunForActor(deps.prisma, actor, input.sopRunId);
  const definition = sopDefinitionOf(run.definition, run.id, "sop_runs");
  const { node, step } = currentHumanStep(run, definition);
  const path = readJsonColumn(
    PathArray,
    run.path,
    { table: "sop_runs", column: "path", id: run.id },
    { fallback: [] },
  );
  const next = nextSopNode(definition, node.id, input.branchId);
  if (!next.ok) throw new ClientError("BAD_REQUEST", next.message);
  const noticeBotId = eventBotId(run.group);

  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sop_runs WHERE id = ${run.id} FOR NO KEY UPDATE`;
    const current = await tx.sopStepRun.findUnique({
      where: { id: step.id },
      select: { status: true },
    });
    if (current?.status !== "waiting_human") {
      throw new ClientError("CONFLICT", "The approval gate is no longer waiting.");
    }
    const now = new Date();
    await tx.sopStepRun.update({
      where: { id: step.id },
      data: {
        status: "completed",
        branchId: input.branchId ?? null,
        completedAt: now,
        output: { approved: true },
      },
    });
    if (!next.node) {
      await tx.sopRun.update({
        where: { id: run.id },
        data: { status: "completed", completedAt: now },
      });
      const notice = await postSopNotice(tx, {
        spaceId: actor.spaceId,
        threadId: run.threadId,
        botId: noticeBotId,
        sopRunId: run.id,
        stepId: node.id,
        status: "completed",
        text: `SOP "${run.sop.name}" is complete.`,
      });
      return { eventSeq: notice.event.seq, runId: null, stepRunId: null, timeoutAt: null };
    }
    const nextPath = [...path, next.node.id];
    if (sopNodeIsHuman(next.node)) {
      await tx.sopRun.update({
        where: { id: run.id },
        data: { status: "waiting_human", currentStepId: next.node.id, path: nextPath },
      });
      await tx.sopStepRun.create({
        data: {
          sopRunId: run.id,
          stepId: next.node.id,
          botId: null,
          status: "waiting_human",
          startedAt: now,
          input: { request: sopRunContext(run.context, run.id).request },
        },
      });
      const notice = await postSopNotice(tx, {
        spaceId: actor.spaceId,
        threadId: run.threadId,
        botId: noticeBotId,
        sopRunId: run.id,
        stepId: next.node.id,
        status: "waiting_human",
        text: humanStageNotice(next.node),
      });
      return { eventSeq: notice.event.seq, runId: null, stepRunId: null, timeoutAt: null };
    }
    const stage = stagePrompt(
      run.sop.name,
      definition,
      next.node,
      sopRunContext(run.context, run.id).request,
      completedHistory(definition, path, run.steps),
    );
    const created = await createStageRunInTransaction(tx, {
      spaceId: actor.spaceId,
      userId: run.userId,
      groupId: run.groupId,
      threadId: run.threadId,
      targetBotId: next.node.ownerBotId,
      prompt: stage.prompt,
      body: {
        kind: "notice",
        botId: next.node.ownerBotId,
        text: stage.handoffMessage,
        event: {
          type: "sop.step",
          payload: { sopRunId: run.id, stepId: next.node.id, status: "running" },
        },
      },
      deliveryKey: `sop-stage:${run.id}:${next.node.id}`,
    });
    if ("error" in created) throw new ClientError("CONFLICT", created.error);
    await tx.sopRun.update({
      where: { id: run.id },
      data: { status: "running", currentStepId: next.node.id, path: nextPath },
    });
    const nextStepRun = await tx.sopStepRun.create({
      data: {
        sopRunId: run.id,
        stepId: next.node.id,
        botId: next.node.ownerBotId,
        runId: created.runId,
        status: "running",
        startedAt: now,
        input: {
          request: sopRunContext(run.context, run.id).request,
          prompt: stage.prompt,
        },
      },
    });
    return {
      eventSeq: created.eventSeq,
      runId: created.runId,
      stepRunId: nextStepRun.id,
      timeoutAt: stageTimeoutAt(next.node, now),
    };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);

  await deps.events.notify(run.threadId, committed.eventSeq);
  await deps.events.publishSpaceChange?.(actor.spaceId, "runs");
  getLogger().info("sop.approval", {
    "sop.run_id": run.id,
    "sop.step_id": node.id,
    "user.id": actor.userId,
    "sop.decision": "approved",
    "sop.wait_ms": Date.now() - (step.startedAt?.getTime() ?? Date.now()),
  });
  if (committed.runId) {
    await wakeRun(deps.jobs, committed.runId);
    if (committed.stepRunId && committed.timeoutAt && next.node) {
      await bestEffort(
        "schedule the SOP stage timeout",
        deps.jobs.enqueue(
          sopStepTimeoutJob(run.id, next.node.id, committed.stepRunId, committed.timeoutAt),
        ),
      );
    }
  }
  return sopRunDto(await loadRunForActor(deps.prisma, actor, run.id));
}

/** Returns the process to the parent stage after a person rejects the current gate. */
export async function rejectSopStep(
  deps: SopRunDeps,
  actor: Actor,
  input: { sopRunId: string; reason: string },
): Promise<SopRun> {
  const run = await loadRunForActor(deps.prisma, actor, input.sopRunId);
  const definition = sopDefinitionOf(run.definition, run.id, "sop_runs");
  const { node, step } = currentHumanStep(run, definition);
  const path = readJsonColumn(
    PathArray,
    run.path,
    { table: "sop_runs", column: "path", id: run.id },
    { fallback: [] },
  );
  const parentPath = sopPathAfterReject(path);
  const parentId = parentPath.at(-1);
  const parent = parentId ? sopNodeById(definition, parentId) : undefined;
  const noticeBotId = eventBotId(run.group);

  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sop_runs WHERE id = ${run.id} FOR NO KEY UPDATE`;
    const current = await tx.sopStepRun.findUnique({
      where: { id: step.id },
      select: { status: true },
    });
    if (current?.status !== "waiting_human") {
      throw new ClientError("CONFLICT", "The approval gate is no longer waiting.");
    }
    const now = new Date();
    await tx.sopStepRun.update({
      where: { id: step.id },
      data: {
        status: "rejected",
        branchId: null,
        completedAt: now,
        output: { rejected: true, reason: input.reason },
      },
    });
    if (!parent || !parentId) {
      await tx.sopRun.update({
        where: { id: run.id },
        data: { status: "cancelled", completedAt: now, currentStepId: null, path: parentPath },
      });
      const notice = await postSopNotice(tx, {
        spaceId: actor.spaceId,
        threadId: run.threadId,
        botId: noticeBotId,
        sopRunId: run.id,
        stepId: node.id,
        status: "cancelled",
        text: `SOP "${run.sop.name}" was rejected and ended.\n${input.reason}`,
      });
      return { eventSeq: notice.event.seq, runId: null, stepRunId: null, timeoutAt: null };
    }
    const parentStep = run.steps.find((candidate) => candidate.stepId === parentId);
    if (!parentStep) throw new ClientError("CONFLICT", "The parent stage is missing.");
    if (sopNodeIsHuman(parent)) {
      await tx.sopStepRun.update({
        where: { id: parentStep.id },
        data: {
          status: "waiting_human",
          branchId: null,
          completedAt: null,
          startedAt: now,
          output: {},
        },
      });
      await tx.sopRun.update({
        where: { id: run.id },
        data: { status: "waiting_human", currentStepId: parentId, path: parentPath },
      });
      const notice = await postSopNotice(tx, {
        spaceId: actor.spaceId,
        threadId: run.threadId,
        botId: noticeBotId,
        sopRunId: run.id,
        stepId: parentId,
        status: "waiting_human",
        text: `Returned to "${parent.name}".\n${input.reason}\n\n${humanStageNotice(parent)}`,
      });
      return { eventSeq: notice.event.seq, runId: null, stepRunId: null, timeoutAt: null };
    }
    const stage = stagePrompt(
      run.sop.name,
      definition,
      parent,
      sopRunContext(run.context, run.id).request,
      completedHistory(definition, parentPath.slice(0, -1), run.steps),
    );
    const created = await createStageRunInTransaction(tx, {
      spaceId: actor.spaceId,
      userId: run.userId,
      groupId: run.groupId,
      threadId: run.threadId,
      targetBotId: parent.ownerBotId,
      prompt: stage.prompt,
      body: {
        kind: "notice",
        botId: parent.ownerBotId,
        text: `Returned from "${node.name}": ${input.reason}\n\n${stage.handoffMessage}`,
        event: {
          type: "sop.step",
          payload: { sopRunId: run.id, stepId: parentId, status: "running" },
        },
      },
      deliveryKey: `sop-retry:${run.id}:${parentId}:${step.id}`,
    });
    if ("error" in created) throw new ClientError("CONFLICT", created.error);
    await tx.sopStepRun.update({
      where: { id: parentStep.id },
      data: {
        status: "running",
        branchId: null,
        completedAt: null,
        startedAt: now,
        runId: created.runId,
        output: {},
        input: {
          request: sopRunContext(run.context, run.id).request,
          prompt: stage.prompt,
        },
      },
    });
    await tx.sopRun.update({
      where: { id: run.id },
      data: { status: "running", currentStepId: parentId, path: parentPath },
    });
    return {
      eventSeq: created.eventSeq,
      runId: created.runId,
      stepRunId: parentStep.id,
      timeoutAt: stageTimeoutAt(parent, now),
    };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);

  await deps.events.notify(run.threadId, committed.eventSeq);
  await deps.events.publishSpaceChange?.(actor.spaceId, "runs");
  getLogger().info("sop.approval", {
    "sop.run_id": run.id,
    "sop.step_id": node.id,
    "user.id": actor.userId,
    "sop.decision": "rejected",
    "sop.wait_ms": Date.now() - (step.startedAt?.getTime() ?? Date.now()),
  });
  if (committed.runId) {
    await wakeRun(deps.jobs, committed.runId);
    if (committed.stepRunId && committed.timeoutAt && parent) {
      await bestEffort(
        "schedule the SOP stage timeout",
        deps.jobs.enqueue(
          sopStepTimeoutJob(run.id, parent.id, committed.stepRunId, committed.timeoutAt),
        ),
      );
    }
  }
  return sopRunDto(await loadRunForActor(deps.prisma, actor, run.id));
}

/** Retries a stage that timed out or needs review, starting its owner bot again. */
export async function retrySopStep(
  deps: SopRunDeps,
  actor: Actor,
  input: { sopRunId: string },
): Promise<SopRun> {
  const run = await loadRunForActor(deps.prisma, actor, input.sopRunId);
  if (run.status !== "waiting_human" || !run.currentStepId) {
    throw new ClientError("CONFLICT", "This process is not waiting for a person.");
  }
  const definition = sopDefinitionOf(run.definition, run.id, "sop_runs");
  const node = sopNodeById(definition, run.currentStepId);
  const step = run.steps.find((candidate) => candidate.stepId === run.currentStepId);
  if (!node || !step) throw new ClientError("CONFLICT", "The current stage is missing.");
  if (!["needs_review", "timed_out"].includes(step.status)) {
    throw new ClientError("CONFLICT", "This stage does not need a retry.");
  }
  if (sopNodeIsHuman(node)) {
    throw new ClientError("BAD_REQUEST", "Approve or reject this gate instead.");
  }
  const path = readJsonColumn(
    PathArray,
    run.path,
    { table: "sop_runs", column: "path", id: run.id },
    { fallback: [] },
  );
  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sop_runs WHERE id = ${run.id} FOR NO KEY UPDATE`;
    const current = await tx.sopStepRun.findUnique({
      where: { id: step.id },
      select: { status: true },
    });
    if (!current || !["needs_review", "timed_out"].includes(current.status)) {
      throw new ClientError("CONFLICT", "This stage does not need a retry.");
    }
    const now = new Date();
    const stage = stagePrompt(
      run.sop.name,
      definition,
      node,
      sopRunContext(run.context, run.id).request,
      completedHistory(definition, path.slice(0, -1), run.steps),
    );
    const created = await createStageRunInTransaction(tx, {
      spaceId: actor.spaceId,
      userId: run.userId,
      groupId: run.groupId,
      threadId: run.threadId,
      targetBotId: node.ownerBotId,
      prompt: stage.prompt,
      body: {
        kind: "notice",
        botId: node.ownerBotId,
        text: `Retrying "${node.name}"\n\n${stage.handoffMessage}`,
        event: {
          type: "sop.step",
          payload: { sopRunId: run.id, stepId: node.id, status: "running" },
        },
      },
      deliveryKey: `sop-retry:${run.id}:${node.id}:${step.id}`,
    });
    if ("error" in created) throw new ClientError("CONFLICT", created.error);
    await tx.sopStepRun.update({
      where: { id: step.id },
      data: {
        status: "running",
        branchId: null,
        completedAt: null,
        startedAt: now,
        runId: created.runId,
        output: {},
        input: {
          request: sopRunContext(run.context, run.id).request,
          prompt: stage.prompt,
        },
      },
    });
    await tx.sopRun.update({
      where: { id: run.id },
      data: { status: "running", currentStepId: node.id, path },
    });
    return {
      eventSeq: created.eventSeq,
      runId: created.runId,
      stepRunId: step.id,
      timeoutAt: stageTimeoutAt(node, now),
    };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);

  await deps.events.notify(run.threadId, committed.eventSeq);
  await deps.events.publishSpaceChange?.(actor.spaceId, "runs");
  getLogger().info("sop.stage.retried", {
    "sop.run_id": run.id,
    "sop.step_id": node.id,
    "run.id": committed.runId,
    "user.id": actor.userId,
  });
  await wakeRun(deps.jobs, committed.runId);
  await bestEffort(
    "schedule the SOP stage timeout",
    deps.jobs.enqueue(sopStepTimeoutJob(run.id, node.id, committed.stepRunId, committed.timeoutAt)),
  );
  return sopRunDto(await loadRunForActor(deps.prisma, actor, run.id));
}

/**
 * A person accepts a bot stage that ended without reporting completion, choosing the outcome
 * branch the model did not. The stage keeps the reply it already posted as its summary.
 */
export async function acceptSopStep(
  deps: SopRunDeps,
  actor: Actor,
  input: { sopRunId: string; branchId?: string },
): Promise<SopRun> {
  const run = await loadRunForActor(deps.prisma, actor, input.sopRunId);
  const definition = sopDefinitionOf(run.definition, run.id, "sop_runs");
  const { node, step } = currentNeedsReviewStep(run, definition);
  const path = readJsonColumn(
    PathArray,
    run.path,
    { table: "sop_runs", column: "path", id: run.id },
    { fallback: [] },
  );
  const next = nextSopNode(definition, node.id, input.branchId);
  if (!next.ok) throw new ClientError("BAD_REQUEST", next.message);
  const noticeBotId = eventBotId(run.group);
  const reply = step.runId
    ? await deps.prisma.message.findFirst({
        where: { runId: step.runId, role: "bot" },
        orderBy: { seq: "desc" },
        select: { id: true, blocks: true },
      })
    : null;
  const summary =
    (reply
      ? storedMessageBlocks(reply)
          .filter((block) => block.kind === "text")
          .map((block) => block.text)
          .join("\n")
          .trim()
      : "") || "Accepted after review.";
  const outputSummary = summary.slice(0, SOP_DONE_WHEN_MAX);

  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM sop_runs WHERE id = ${run.id} FOR NO KEY UPDATE`;
    const current = await tx.sopStepRun.findUnique({
      where: { id: step.id },
      select: { status: true },
    });
    if (current?.status !== "needs_review") {
      throw new ClientError("CONFLICT", "This stage does not need review.");
    }
    const now = new Date();
    await tx.sopStepRun.update({
      where: { id: step.id },
      data: {
        status: "completed",
        branchId: input.branchId ?? null,
        completedAt: now,
        output: { summary: outputSummary, artifacts: [] },
      },
    });
    if (!next.node) {
      await tx.sopRun.update({
        where: { id: run.id },
        data: { status: "completed", completedAt: now },
      });
      const notice = await postSopNotice(tx, {
        spaceId: actor.spaceId,
        threadId: run.threadId,
        botId: noticeBotId,
        sopRunId: run.id,
        stepId: node.id,
        status: "completed",
        text: `SOP "${run.sop.name}" is complete.`,
      });
      return { eventSeq: notice.event.seq, runId: null, stepRunId: null, timeoutAt: null };
    }
    const nextPath = [...path, next.node.id];
    if (sopNodeIsHuman(next.node)) {
      await tx.sopRun.update({
        where: { id: run.id },
        data: { status: "waiting_human", currentStepId: next.node.id, path: nextPath },
      });
      await tx.sopStepRun.create({
        data: {
          sopRunId: run.id,
          stepId: next.node.id,
          botId: null,
          status: "waiting_human",
          startedAt: now,
          input: { request: sopRunContext(run.context, run.id).request },
        },
      });
      const notice = await postSopNotice(tx, {
        spaceId: actor.spaceId,
        threadId: run.threadId,
        botId: noticeBotId,
        sopRunId: run.id,
        stepId: next.node.id,
        status: "waiting_human",
        text: humanStageNotice(next.node),
      });
      return { eventSeq: notice.event.seq, runId: null, stepRunId: null, timeoutAt: null };
    }
    const stage = stagePrompt(
      run.sop.name,
      definition,
      next.node,
      sopRunContext(run.context, run.id).request,
      completedHistory(definition, path, run.steps),
    );
    const created = await createStageRunInTransaction(tx, {
      spaceId: actor.spaceId,
      userId: run.userId,
      groupId: run.groupId,
      threadId: run.threadId,
      targetBotId: next.node.ownerBotId,
      prompt: stage.prompt,
      body: {
        kind: "notice",
        botId: next.node.ownerBotId,
        text: stage.handoffMessage,
        event: {
          type: "sop.step",
          payload: { sopRunId: run.id, stepId: next.node.id, status: "running" },
        },
      },
      deliveryKey: `sop-stage:${run.id}:${next.node.id}`,
    });
    if ("error" in created) throw new ClientError("CONFLICT", created.error);
    await tx.sopRun.update({
      where: { id: run.id },
      data: { status: "running", currentStepId: next.node.id, path: nextPath },
    });
    const nextStepRun = await tx.sopStepRun.create({
      data: {
        sopRunId: run.id,
        stepId: next.node.id,
        botId: next.node.ownerBotId,
        runId: created.runId,
        status: "running",
        startedAt: now,
        input: {
          request: sopRunContext(run.context, run.id).request,
          prompt: stage.prompt,
        },
      },
    });
    return {
      eventSeq: created.eventSeq,
      runId: created.runId,
      stepRunId: nextStepRun.id,
      timeoutAt: stageTimeoutAt(next.node, now),
    };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);

  await deps.events.notify(run.threadId, committed.eventSeq);
  await deps.events.publishSpaceChange?.(actor.spaceId, "runs");
  getLogger().info("sop.approval", {
    "sop.run_id": run.id,
    "sop.step_id": node.id,
    "user.id": actor.userId,
    "sop.decision": "accepted",
    "sop.wait_ms": Date.now() - (step.startedAt?.getTime() ?? Date.now()),
  });
  if (committed.runId) {
    await wakeRun(deps.jobs, committed.runId);
    if (committed.stepRunId && committed.timeoutAt && next.node) {
      await bestEffort(
        "schedule the SOP stage timeout",
        deps.jobs.enqueue(
          sopStepTimeoutJob(run.id, next.node.id, committed.stepRunId, committed.timeoutAt),
        ),
      );
    }
  }
  return sopRunDto(await loadRunForActor(deps.prisma, actor, run.id));
}
