import { randomUUID } from "node:crypto";
import type { BackgroundJob } from "@rakazo/adapter-kit";
import type { SopDefinition } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import {
  acceptSopStep,
  approveSopStep,
  cancelSopRun,
  completeSopStage,
  markSopStageNeedsReview,
  rejectSopStep,
  retrySopStep,
  startSopRun,
  timeoutSopStep,
} from "./sop-run.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;
const previousLogger = getLogger();

const definition: SopDefinition = {
  start: "intake",
  nodes: [
    {
      id: "intake",
      name: "Intake",
      ownerBotId: "BOT_A",
      instruction: "Read the request and classify it.",
      doneWhen: "The request has a category.",
      artifacts: [],
      branches: [
        { id: "ready", when: "The category is clear", next: "review" },
        { id: "urgent", when: "The request is urgent", next: "review" },
      ],
    },
    {
      id: "review",
      name: "Review",
      ownerBotId: "human",
      instruction: "Approve the category.",
      doneWhen: "Approved.",
      artifacts: [],
      branches: [{ id: "approve", when: "Approved", next: "publish" }],
    },
    {
      id: "publish",
      name: "Publish",
      ownerBotId: "BOT_B",
      instruction: "Publish the answer.",
      doneWhen: "The answer is posted.",
      artifacts: [],
      branches: [],
    },
  ],
};

describePostgres("SOP run execution (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  let group: { id: string; threadId: string };
  let otherBotId: string;
  let jobs: BackgroundJob[];
  let logEvents: ReturnType<typeof createTestSink>["events"];
  let deps: ExecutorDeps;
  const address = `sop-${randomUUID()}@rakazo.test`;

  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    const provisioned = await runAsSystem("SOP fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    identity = {
      userId: provisioned.userId,
      spaceId: provisioned.spaceId,
      botId: provisioned.botId,
      threadId: provisioned.threadId,
    };
    const other = await system.bot.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        name: "Publisher",
        color: "#123456",
      },
    });
    otherBotId = other.id;
    const created = await system.chatGroup.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        name: "Support",
        participationMode: "smart",
        coordinatorBotId: identity.botId,
        members: { create: [{ botId: identity.botId }, { botId: otherBotId }] },
      },
    });
    const thread = await system.thread.create({
      data: { spaceId: identity.spaceId, userId: identity.userId, groupId: created.id },
    });
    group = { id: created.id, threadId: thread.id };
  });

  beforeEach(async () => {
    await system.sopRun.deleteMany({ where: { groupId: group.id } });
    await system.sop.deleteMany({ where: { spaceId: identity.spaceId } });
    jobs = [];
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink] }));
    logEvents = sink.events;
    deps = {
      prisma: system,
      jobs: {
        enqueue: async (job: BackgroundJob) => void jobs.push(job),
      },
      events: {
        notify: async () => undefined,
        publishSpaceChange: async () => undefined,
      },
    } as unknown as ExecutorDeps;
  });
  afterEach(() => installLogger(previousLogger));

  afterAll(async () => {
    if (identity) {
      await system.sopRun.deleteMany({ where: { groupId: group.id } });
      await system.sop.deleteMany({ where: { spaceId: identity.spaceId } });
      await system.chatGroup.deleteMany({ where: { id: group.id } });
      await system.bot.deleteMany({ where: { id: otherBotId } });
      await system.messagingIdentity.deleteMany({ where: { address } });
      await system.organization.deleteMany({ where: { id: identity.spaceId } });
      await system.user.deleteMany({ where: { id: identity.userId } });
    }
    if (db) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  async function createSop() {
    return system.sop.create({
      data: {
        spaceId: identity.spaceId,
        groupId: group.id,
        name: "Support triage",
        description: "",
        definition: {
          ...definition,
          nodes: definition.nodes.map((node) => ({
            ...node,
            ownerBotId:
              node.ownerBotId === "BOT_A"
                ? identity.botId
                : node.ownerBotId === "BOT_B"
                  ? otherBotId
                  : node.ownerBotId,
          })),
        },
        status: "published",
        createdByUserId: identity.userId,
      },
    });
  }

  const actor = () => ({ userId: identity.userId, spaceId: identity.spaceId });

  it("starts at a bot stage and waits for the human approval gate", async () => {
    const sop = await createSop();
    const started = await startSopRun(deps, actor(), {
      sopId: sop.id,
      groupId: group.id,
      message: "Where is my refund?",
    });
    expect(started.status).toBe("running");
    expect(started.steps).toHaveLength(1);
    expect(started.steps[0]).toMatchObject({
      stepId: "intake",
      botId: identity.botId,
      status: "running",
    });
    const stageRunId = started.steps[0]!.runId!;
    expect(jobs.some((job) => job.name === "run.continue")).toBe(true);
    expect(jobs.some((job) => job.name === "sop.step.timeout")).toBe(true);
    expect(logEvents).toContainEqual(
      expect.objectContaining({
        message: "sop.stage.started",
        "sop.run_id": started.id,
        "sop.step_id": "intake",
        "run.id": stageRunId,
        "group.id": group.id,
      }),
    );

    const advanced = await completeSopStage(deps, {
      runId: stageRunId,
      spaceId: identity.spaceId,
      groupId: group.id,
      botId: identity.botId,
      summary: "Refund question",
      artifacts: ["ticket.md"],
      branchId: "ready",
    });
    expect(advanced).toMatchObject({ ok: true, status: "waiting_human", nextStepId: "review" });
    expect(logEvents).toContainEqual(
      expect.objectContaining({
        message: "sop.stage.completed",
        "sop.step_id": "intake",
        "sop.next_step_id": "review",
        "sop.branch_id": "ready",
        "sop.duration_ms": expect.any(Number),
      }),
    );

    const waiting = await system.sopRun.findUniqueOrThrow({
      where: { id: started.id },
      include: { steps: { orderBy: { startedAt: "asc" } } },
    });
    expect(waiting.status).toBe("waiting_human");
    expect(waiting.currentStepId).toBe("review");
    expect(waiting.path).toEqual(["intake", "review"]);
    expect(waiting.steps.map((step) => [step.stepId, step.status])).toEqual([
      ["intake", "completed"],
      ["review", "waiting_human"],
    ]);
  });

  it("approves the gate and starts the next bot stage", async () => {
    const sop = await createSop();
    const started = await startSopRun(deps, actor(), {
      sopId: sop.id,
      groupId: group.id,
      message: "Where is my refund?",
    });
    await completeSopStage(deps, {
      runId: started.steps[0]!.runId!,
      spaceId: identity.spaceId,
      groupId: group.id,
      botId: identity.botId,
      summary: "Refund question",
      artifacts: [],
      branchId: "ready",
    });

    const approved = await approveSopStep(deps, actor(), {
      sopRunId: started.id,
      branchId: "approve",
    });
    expect(approved.status).toBe("running");
    expect(approved.currentStepId).toBe("publish");
    expect(approved.steps.map((step) => [step.stepId, step.status])).toEqual([
      ["intake", "completed"],
      ["review", "completed"],
      ["publish", "running"],
    ]);
    const publishRun = approved.steps.find((step) => step.stepId === "publish")!.runId;
    expect(publishRun).toBeTruthy();
    expect(logEvents).toContainEqual(
      expect.objectContaining({
        message: "sop.approval",
        "sop.run_id": started.id,
        "sop.decision": "approved",
        "user.id": identity.userId,
      }),
    );
    expect(jobs.some((job) => job.name === "run.continue")).toBe(true);
    const stageRun = await system.run.findUniqueOrThrow({
      where: { id: publishRun! },
      select: { sourceMessageId: true },
    });
    expect(stageRun.sourceMessageId).toBeTruthy();
    const message = await system.message.findUnique({
      where: { id: stageRun.sourceMessageId! },
    });
    expect(message).not.toBeNull();
  });

  it("rejects a gate back to its parent stage and reuses the parent step", async () => {
    const sop = await createSop();
    const started = await startSopRun(deps, actor(), {
      sopId: sop.id,
      groupId: group.id,
      message: "Where is my refund?",
    });
    await completeSopStage(deps, {
      runId: started.steps[0]!.runId!,
      spaceId: identity.spaceId,
      groupId: group.id,
      botId: identity.botId,
      summary: "Refund question",
      artifacts: [],
      branchId: "ready",
    });
    const rejected = await rejectSopStep(deps, actor(), {
      sopRunId: started.id,
      reason: "Wrong category",
    });
    expect(rejected.status).toBe("running");
    expect(rejected.currentStepId).toBe("intake");
    const intake = rejected.steps.find((step) => step.stepId === "intake")!;
    const review = rejected.steps.find((step) => step.stepId === "review")!;
    expect(intake.status).toBe("running");
    expect(review.status).toBe("rejected");
    expect(intake.runId).not.toBe(started.steps[0]!.runId);
    expect(logEvents).toContainEqual(
      expect.objectContaining({
        message: "sop.approval",
        "sop.decision": "rejected",
      }),
    );
  });

  it("times out a running stage and waits for a person", async () => {
    const sop = await createSop();
    const started = await startSopRun(deps, actor(), {
      sopId: sop.id,
      groupId: group.id,
      message: "Where is my refund?",
    });
    await timeoutSopStep(deps, { sopRunId: started.id, stepId: "intake" });
    const timedOut = await system.sopRun.findUniqueOrThrow({
      where: { id: started.id },
      include: { steps: true },
    });
    expect(timedOut.status).toBe("waiting_human");
    expect(timedOut.steps[0]!.status).toBe("timed_out");
    expect(logEvents).toContainEqual(
      expect.objectContaining({ message: "sop.stage.timed_out", "sop.step_id": "intake" }),
    );
  });

  it("marks a stage that ended without reporting completion for review", async () => {
    const sop = await createSop();
    const started = await startSopRun(deps, actor(), {
      sopId: sop.id,
      groupId: group.id,
      message: "Where is my refund?",
    });
    await markSopStageNeedsReview(deps, {
      id: started.steps[0]!.runId!,
      spaceId: identity.spaceId,
      threadId: group.threadId,
      botId: identity.botId,
    });
    const reviewed = await system.sopRun.findUniqueOrThrow({
      where: { id: started.id },
      include: { steps: true },
    });
    expect(reviewed.status).toBe("waiting_human");
    expect(reviewed.steps[0]!.status).toBe("needs_review");
    expect(logEvents).toContainEqual(
      expect.objectContaining({
        message: "sop.stage.needs_review",
        "run.id": started.steps[0]!.runId,
      }),
    );
  });

  it("starts a stage that needs review again", async () => {
    const sop = await createSop();
    const started = await startSopRun(deps, actor(), {
      sopId: sop.id,
      groupId: group.id,
      message: "Where is my refund?",
    });
    const originalRunId = started.steps[0]!.runId!;
    await markSopStageNeedsReview(deps, {
      id: originalRunId,
      spaceId: identity.spaceId,
      threadId: group.threadId,
      botId: identity.botId,
    });
    const retried = await retrySopStep(deps, actor(), { sopRunId: started.id });
    expect(retried.status).toBe("running");
    expect(retried.steps[0]).toMatchObject({ stepId: "intake", status: "running" });
    expect(retried.steps[0]!.runId).not.toBe(originalRunId);
    expect(jobs.some((job) => job.name === "sop.step.timeout")).toBe(true);
    expect(logEvents).toContainEqual(
      expect.objectContaining({ message: "sop.stage.retried", "sop.step_id": "intake" }),
    );
  });

  it("accepts a stage that needs review and starts the next stage", async () => {
    const sop = await createSop();
    const started = await startSopRun(deps, actor(), {
      sopId: sop.id,
      groupId: group.id,
      message: "Where is my refund?",
    });
    const stageRunId = started.steps[0]!.runId!;
    await markSopStageNeedsReview(deps, {
      id: stageRunId,
      spaceId: identity.spaceId,
      threadId: group.threadId,
      botId: identity.botId,
    });
    const accepted = await acceptSopStep(deps, actor(), {
      sopRunId: started.id,
      branchId: "ready",
    });
    expect(accepted.status).toBe("waiting_human");
    expect(accepted.currentStepId).toBe("review");
    expect(accepted.steps.map((step) => [step.stepId, step.status])).toEqual([
      ["intake", "completed"],
      ["review", "waiting_human"],
    ]);
    expect(logEvents).toContainEqual(
      expect.objectContaining({
        message: "sop.approval",
        "sop.decision": "accepted",
        "user.id": identity.userId,
      }),
    );
  });

  it("cancels the process and its active stage run", async () => {
    const sop = await createSop();
    const started = await startSopRun(deps, actor(), {
      sopId: sop.id,
      groupId: group.id,
      message: "Where is my refund?",
    });
    const cancelled = await cancelSopRun(deps, actor(), { sopRunId: started.id });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.steps[0]!.status).toBe("cancelled");
    const stageRun = await system.run.findUnique({
      where: { id: started.steps[0]!.runId! },
    });
    expect(stageRun?.status).toBe("cancelled");
    expect(logEvents).toContainEqual(
      expect.objectContaining({ message: "sop.stage.cancelled", "user.id": identity.userId }),
    );
  });

  it("advances a stage only once under concurrent completion", async () => {
    const sop = await createSop();
    const started = await startSopRun(deps, actor(), {
      sopId: sop.id,
      groupId: group.id,
      message: "Where is my refund?",
    });
    const input = {
      runId: started.steps[0]!.runId!,
      spaceId: identity.spaceId,
      groupId: group.id,
      botId: identity.botId,
      summary: "Refund question",
      artifacts: [],
      branchId: "ready",
    };
    const results = await Promise.allSettled([
      completeSopStage(deps, input),
      completeSopStage(deps, input),
    ]);
    expect(results.every((result) => result.status === "fulfilled")).toBe(true);
    const reviewSteps = await system.sopStepRun.findMany({
      where: { sopRunId: started.id, stepId: "review" },
    });
    expect(reviewSteps).toHaveLength(1);
  });

  it("refuses completion from a run that is not this stage", async () => {
    const sop = await createSop();
    const started = await startSopRun(deps, actor(), {
      sopId: sop.id,
      groupId: group.id,
      message: "Where is my refund?",
    });
    await expect(
      completeSopStage(deps, {
        runId: started.steps[0]!.runId!,
        spaceId: identity.spaceId,
        groupId: group.id,
        botId: otherBotId,
        summary: "Not mine",
        artifacts: [],
      }),
    ).rejects.toBeInstanceOf(ClientError);
  });
});
