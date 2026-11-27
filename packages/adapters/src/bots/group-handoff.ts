import { MessageBlock } from "@rakazo/contracts";
import {
  BOT_MESSAGE_MAX_LENGTH,
  BOT_MESSAGE_TOO_LONG,
  botMessageContext,
  botMessageHopExhausted,
  nextBotMessageHop,
  renderBotGroupDirectory,
  renderGroupMembersContext,
  resolveBotAddress,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  IsolationError,
  lockSpaceGroup,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  touchGroupUpdatedAt,
} from "@rakazo/db";
import { runLeaseFor } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";

/** What the group shows, and which bot produced it. */
export type StageRunBody =
  | {
      kind: "handoff";
      fromBotId: string;
      text: string;
      /** Blocks of the message that handed work to `fromBotId`, for the hop count. */
      sourceBlocks?: MessageBlock[];
    }
  | {
      kind: "notice";
      botId: string;
      text: string;
      event: { type: "sop.step"; payload: Record<string, unknown> };
    };

export type StageRunInput = {
  spaceId: string;
  userId: string;
  groupId: string;
  threadId: string;
  targetBotId: string;
  /** The full model prompt. The group only shows `body.text`. */
  prompt: string;
  body: StageRunBody;
  files?: Array<Extract<MessageBlock, { kind: "image" | "file" }>>;
  /** Stable id so a repeated call returns the stage it already created. */
  deliveryKey: string;
  /** The run that authorizes writing this thread, when the caller is one. */
  sourceRunId?: string;
  lease?: ReturnType<typeof runLeaseFor>;
};

export type StageRunResult =
  | { error: string }
  | {
      ok: true;
      botId: string;
      runId: string;
      messageId: string;
      eventSeq: number;
      threadId: string;
    };

/**
 * Creates the visible stage message, the receiving task and its run in one transaction.
 * A handoff continues the chain's hop count; a notice starts a stage without a handoff.
 */
export async function createStageRunInTransaction(
  tx: Prisma.TransactionClient,
  input: StageRunInput,
): Promise<StageRunResult> {
  let block: MessageBlock;
  if (input.body.kind === "handoff") {
    const sourceBlocks = input.body.sourceBlocks ?? [];
    const sourceHandoff = sourceBlocks.find(
      (candidate): candidate is Extract<MessageBlock, { kind: "handoff" }> =>
        candidate.kind === "handoff",
    );
    const hop = nextBotMessageHop(sourceHandoff?.hop ?? botMessageContext(sourceBlocks)?.hop);
    if (botMessageHopExhausted(hop)) {
      return {
        error:
          "group handoff limit reached for this chain; finish the current stage in the shared thread instead",
      };
    }
    block = {
      kind: "handoff",
      fromBotId: input.body.fromBotId,
      toBotId: input.targetBotId,
      text: input.body.text,
      hop,
    };
  } else {
    block = { kind: "text", text: input.body.text };
  }
  const authorBotId = input.body.kind === "handoff" ? input.body.fromBotId : input.body.botId;
  const message = await createThreadMessageInTransaction(tx, {
    threadId: input.threadId,
    role: "bot",
    blocks: [block, ...(input.files ?? [])],
    botId: authorBotId,
    runId: input.sourceRunId,
    clientNonce: input.deliveryKey,
    lease: input.lease,
  });
  const task = await tx.task.create({
    data: {
      spaceId: input.spaceId,
      botId: input.targetBotId,
      threadId: input.threadId,
      userId: input.userId,
      prompt: input.prompt,
      status: "queued",
    },
  });
  const nextRun = await tx.run.create({
    data: {
      spaceId: input.spaceId,
      botId: input.targetBotId,
      threadId: input.threadId,
      taskId: task.id,
      userId: input.userId,
      status: "queued",
      trigger: "follow_up",
      sourceMessageId: message.id,
    },
  });
  const event =
    input.body.kind === "handoff"
      ? await appendEventInTransaction(tx, {
          spaceId: input.spaceId,
          threadId: input.threadId,
          botId: authorBotId,
          type: "group.handoff",
          runId: input.sourceRunId,
          lease: input.lease,
          payload: {
            messageId: message.id,
            fromBotId: input.body.fromBotId,
            toBotId: input.targetBotId,
            text: input.body.text,
          },
        })
      : await appendEventInTransaction(tx, {
          spaceId: input.spaceId,
          threadId: input.threadId,
          botId: authorBotId,
          type: input.body.event.type,
          payload: { ...input.body.event.payload, messageId: message.id },
        });
  await touchGroupUpdatedAt(tx, input.groupId);
  return {
    ok: true,
    botId: input.targetBotId,
    runId: nextRun.id,
    messageId: message.id,
    eventSeq: event.seq,
    threadId: input.threadId,
  };
}

/**
 * Locks the group, verifies the source run may hand work over, and creates the next stage.
 * A refused handoff returns an error and writes nothing.
 */
export async function handoffToGroupBotInTransaction(
  tx: Prisma.TransactionClient,
  deps: Pick<ExecutorDeps, "runLease">,
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    userId: string;
  },
  groupId: string,
  input: {
    bot_id?: string;
    confirm_name?: string;
    message: string;
    deliveryKey?: string;
    files?: Array<Extract<MessageBlock, { kind: "image" | "file" }>>;
    /** SOP stages may hand work to the bot that already owns the previous stage. */
    allowSelf?: boolean;
    /** The full model prompt; the group only shows `message`. */
    prompt?: string;
  },
) {
  const text = input.message.trim();
  try {
    await lockSpaceGroup(tx, run, groupId);
  } catch (error) {
    if (error instanceof IsolationError) return { error: "group is no longer available" } as const;
    throw error;
  }
  const group = await tx.chatGroup.findFirst({
    where: { id: groupId, spaceId: run.spaceId, archivedAt: null },
    include: {
      thread: { select: { id: true } },
      members: {
        where: { bot: { archivedAt: null } },
        include: { bot: { select: { id: true, name: true } } },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!group?.thread) return { error: "group is no longer available" } as const;
  const targetThreadId = group.thread.id;
  // Match message_bot's lock order and serialize source cancellation/clearing with delivery.
  for (const threadId of [...new Set([run.threadId, targetThreadId])].sort()) {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
  }
  const activeSource = await tx.run.findFirst({
    where: {
      id: run.id,
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      userId: run.userId,
      status: "running",
    },
    select: {
      id: true,
      thread: { select: { groupId: true } },
      sourceMessage: { select: { blocks: true } },
    },
  });
  if (!activeSource) return { error: "source run is no longer active" } as const;
  const inGroup = targetThreadId === run.threadId;
  if (!inGroup && activeSource.thread.groupId) {
    return { error: "group handoffs must stay in the current group" } as const;
  }
  if (!group.members.some((member) => member.bot.id === run.botId)) {
    return { error: "source bot is no longer a group member" } as const;
  }

  // A group stage has one owner; an outside turn can send several independent tasks.
  const deliveryKey = `group-handoff:${inGroup ? run.id : (input.deliveryKey ?? run.id)}`;
  const existing = await tx.message.findUnique({
    where: { threadId_clientNonce: { threadId: targetThreadId, clientNonce: deliveryKey } },
    select: {
      id: true,
      sourceRuns: {
        orderBy: { createdAt: "asc" },
        take: 1,
        select: { id: true, botId: true },
      },
    },
  });
  if (existing) {
    const nextRun = existing.sourceRuns[0];
    const event = await tx.event.findFirst({
      where: {
        threadId: targetThreadId,
        type: "group.handoff",
        payload: { path: ["messageId"], equals: existing.id },
      },
      orderBy: { seq: "desc" },
      select: { seq: true },
    });
    if (!nextRun || !event) return { error: "recorded handoff is incomplete" } as const;
    return {
      ok: true,
      botId: nextRun.botId,
      runId: nextRun.id,
      messageId: existing.id,
      eventSeq: event.seq,
      threadId: targetThreadId,
      inGroup,
      groupName: group.name,
    } as const;
  }

  const target = resolveBotAddress(
    group.members.map((member) => member.bot),
    {
      botId: input.bot_id,
      name: input.confirm_name,
    },
  );
  if (!target) return { error: "handoff target is not a group member" } as const;
  const targetId = target.id;
  if (targetId === run.botId && !input.allowSelf) {
    return { error: "cannot hand off to yourself" } as const;
  }

  let sourceBlocks: MessageBlock[] = [];
  if (activeSource.sourceMessage) {
    const parsedSource = MessageBlock.array().safeParse(activeSource.sourceMessage.blocks);
    if (!parsedSource.success) {
      return { error: "cannot verify the group handoff chain" } as const;
    }
    sourceBlocks = parsedSource.data;
  }

  const created = await createStageRunInTransaction(tx, {
    spaceId: run.spaceId,
    userId: run.userId,
    groupId,
    threadId: targetThreadId,
    targetBotId: targetId,
    prompt: input.prompt ?? text,
    body: { kind: "handoff", fromBotId: run.botId, text, sourceBlocks },
    files: input.files,
    deliveryKey,
    sourceRunId: inGroup ? run.id : undefined,
    lease: inGroup ? runLeaseFor(deps, run.id) : undefined,
  });
  if ("error" in created) return created;
  return {
    ok: true,
    botId: created.botId,
    runId: created.runId,
    messageId: created.messageId,
    eventSeq: created.eventSeq,
    threadId: created.threadId,
    inGroup,
    groupName: group.name,
  } as const;
}

export async function handoffToGroupBot(
  deps: Pick<ExecutorDeps, "prisma" | "events" | "jobs" | "runLease">,
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    botId: string;
    userId: string;
  },
  groupId: string,
  input: {
    bot_id?: string;
    confirm_name?: string;
    message: string;
    deliveryKey?: string;
    /** Saved attachments, shown on the handoff and copied to the next bot's computer. */
    files?: Array<Extract<MessageBlock, { kind: "image" | "file" }>>;
    /** The full model prompt; the group only shows `message`. */
    prompt?: string;
  },
) {
  const text = input.message.trim();
  if (!text) {
    return { error: `message must contain 1 to ${BOT_MESSAGE_MAX_LENGTH} characters` } as const;
  }
  if (text.length > BOT_MESSAGE_MAX_LENGTH) return { error: BOT_MESSAGE_TOO_LONG } as const;
  const committed = await deps.prisma.$transaction(async (tx) => {
    return handoffToGroupBotInTransaction(tx, deps, run, groupId, input);
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if ("error" in committed) return committed;
  await deps.events.notify(committed.threadId, committed.eventSeq);
  await wakeRun(deps.jobs, committed.runId);
  return {
    ok: true,
    botId: committed.botId,
    runId: committed.runId,
    groupId,
    groupName: committed.groupName,
    note: committed.inGroup
      ? "Handoff recorded. End this turn without narrating it; the next bot owns the next stage."
      : "Handoff recorded in the selected group. The next bot will reply there. Continue any independent work.",
  };
}

export async function loadGroupContext(
  prisma: PrismaClient,
  groupId: string,
  self: { id: string; name: string },
  sharedSpace = false,
  ownsMessage = false,
): Promise<string | undefined> {
  const group = await prisma.chatGroup.findUnique({
    where: { id: groupId },
    include: {
      members: {
        where: { bot: { archivedAt: null } },
        include: {
          bot: { select: { id: true, name: true, description: true } },
        },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!group) return undefined;
  return renderGroupMembersContext(
    group.name,
    group.members.map((member) => ({ ...member.bot, role: member.role })),
    self,
    sharedSpace,
    ownsMessage,
  );
}

/** Only the current bot's active groups in its space are discoverable. */
export async function loadBotGroupDirectory(
  prisma: PrismaClient,
  actor: { botId: string; spaceId: string },
): Promise<string | undefined> {
  const groups = await prisma.chatGroup.findMany({
    where: {
      spaceId: actor.spaceId,
      archivedAt: null,
      members: { some: { botId: actor.botId, bot: { archivedAt: null } } },
      thread: { isNot: null },
    },
    select: {
      id: true,
      name: true,
      members: {
        where: { bot: { archivedAt: null } },
        select: { bot: { select: { id: true, name: true } } },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: { createdAt: "asc" },
    take: 40,
  });
  return renderBotGroupDirectory(
    groups.map((group) => ({
      id: group.id,
      name: group.name,
      members: group.members.map((member) => member.bot),
    })),
  );
}
