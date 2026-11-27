import { randomUUID } from "node:crypto";
import type { AgentRunRequest, AgentRuntime, SecretStore } from "@rakazo/adapter-kit";
import { loadScopeRedactions } from "@rakazo/adapters";
import type {
  Actor,
  GroupMessageRouting,
  GroupRoutingDecision,
  ResolvedGroupRoutingPolicy,
} from "@rakazo/contracts";
import {
  GROUP_ROUTING_MAX_CONTEXT_CHARS,
  GroupRoutingPolicyOverrideSchema,
} from "@rakazo/contracts";
import {
  buildGroupRoutingPrompt,
  deadlineSignal,
  mentionedGroupBotIds,
  mergeGroupRoutingPolicy,
  parseGroupRoutingDecision,
  redactSecrets,
  smartRoutingUnavailableReason,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { memberHasModelAccess, readJsonColumn, recordUsage, storedMessageBlocks } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

export type GroupRoutingMention =
  | string
  | { kind: "bot" | "group" | "routine" | "connector"; id: string };

export type GroupRoutingTarget = {
  groupId: string;
  threadId: string;
  groupName: string;
  members: ReadonlyArray<{ botId: string; name: string; role?: string }>;
  participationMode: string;
  coordinatorBotId: string | null;
  routingPolicy: unknown;
};

export type GroupRoutingInput = {
  text?: string;
  mentions?: GroupRoutingMention[];
  /** The bot whose message this send replies to, when it replies to one. */
  replyToBotId?: string;
};

export type GroupRoutingResult = {
  botIds: string[];
  namesNobody: boolean;
  policy: ResolvedGroupRoutingPolicy;
  /** The durable decision for `Message.routing`; null for mentions, replies and everyone. */
  routing: GroupMessageRouting | null;
  /** How this message was routed, for the decision log. */
  decision: "mention" | "reply" | "mentions" | "everyone" | "smart" | "fallback";
  /** Why a fallback replaced the model's choice; absent when the model decided. */
  fallbackReason?: string;
};

export interface GroupRoutingDeps {
  prisma: PrismaClient;
  runtime: Pick<AgentRuntime, "run" | "describe">;
  resolveModel: (scope: {
    userId: string;
    spaceId: string;
    botId: string;
  }) => Promise<AgentRunRequest["model"]>;
  secretStore: Pick<SecretStore, "load">;
  /** Deployment secrets to hide from the router prompt. */
  redactionSecrets: readonly string[];
  billingEnabled?: boolean;
}

const FALLBACK_REASON_MAX_LENGTH = 500;

function botMentionIds(mentions: readonly GroupRoutingMention[] | undefined): string[] {
  return (mentions ?? []).flatMap((mention) =>
    typeof mention === "string" ? [mention] : mention.kind === "bot" ? [mention.id] : [],
  );
}

function fallbackReason(reason: string): string {
  return reason.length <= FALLBACK_REASON_MAX_LENGTH
    ? reason
    : `${reason.slice(0, FALLBACK_REASON_MAX_LENGTH - 1)}…`;
}

function fallbackResult(
  policy: ResolvedGroupRoutingPolicy,
  runnableBotIds: ReadonlySet<string>,
  reason: string,
): GroupRoutingResult {
  const coordinator = policy.coordinatorBotId;
  if (policy.fallback === "coordinator" && coordinator && runnableBotIds.has(coordinator)) {
    return {
      botIds: [coordinator],
      namesNobody: false,
      policy,
      decision: "fallback",
      fallbackReason: fallbackReason(reason),
      routing: {
        policy,
        intent: "question",
        responders: [{ botId: coordinator, reason: fallbackReason(reason) }],
        expectsReply: true,
        fallback: true,
      },
    };
  }
  return {
    botIds: [],
    namesNobody: false,
    policy,
    decision: "fallback",
    fallbackReason: fallbackReason(reason),
    routing: {
      policy,
      intent: "question",
      responders: [],
      expectsReply: false,
      fallback: true,
    },
  };
}

function recentMessageText(message: { id: string; blocks: unknown }): string {
  return storedMessageBlocks(message)
    .filter((block) => block.kind === "text")
    .map((block) => block.text)
    .join(" ")
    .trim();
}

function recentMessages(
  rows: ReadonlyArray<{ id: string; role: string; botId: string | null; blocks: unknown }>,
  members: GroupRoutingTarget["members"],
): Array<{ author: string; text: string }> {
  const messages: Array<{ author: string; text: string }> = [];
  let budget = GROUP_ROUTING_MAX_CONTEXT_CHARS;
  for (const row of rows) {
    if (budget <= 0) break;
    const text = recentMessageText(row);
    if (!text) continue;
    const author =
      row.role === "user"
        ? "User"
        : (members.find((member) => member.botId === row.botId)?.name ?? "Bot");
    const trimmed = text.length > budget ? text.slice(text.length - budget) : text;
    messages.unshift({ author, text: trimmed });
    budget -= trimmed.length;
  }
  return messages;
}

/**
 * Decide which group members, if any, answer one unaddressed message.
 * Deterministic mentions and replies skip the model; smart mode runs one classification call.
 */
export function createGroupRouting(deps: GroupRoutingDeps) {
  /** One decision line per unaddressed message, plus a warning when it fell back. */
  function logRouting(
    target: GroupRoutingTarget,
    result: GroupRoutingResult,
    startedAt: number,
  ): void {
    const fields = {
      "group.id": target.groupId,
      "group.mode": result.policy.mode,
      "routing.decision": result.decision,
      "routing.intent": result.routing?.intent,
      "routing.responders": result.botIds.length,
      "routing.fallback": Boolean(result.routing?.fallback),
      "routing.names_nobody": result.namesNobody,
      "routing.elapsed_ms": Date.now() - startedAt,
    };
    getLogger().info("group.routing.decision", fields);
    if (result.decision === "fallback") {
      getLogger().warn("group.routing.fallback", {
        ...fields,
        reason: result.fallbackReason ?? "No default owner was chosen.",
      });
    }
  }

  async function route(input: {
    actor: Actor;
    target: GroupRoutingTarget;
    input: GroupRoutingInput;
    runnableBotIds: ReadonlySet<string>;
  }): Promise<GroupRoutingResult> {
    const startedAt = Date.now();
    const result = await decide(input);
    logRouting(input.target, result, startedAt);
    return result;
  }

  async function decide(input: {
    actor: Actor;
    target: GroupRoutingTarget;
    input: GroupRoutingInput;
    runnableBotIds: ReadonlySet<string>;
  }): Promise<GroupRoutingResult> {
    const { actor, target, runnableBotIds } = input;
    const memberIds = new Set(target.members.map((member) => member.botId));
    const policy = mergeGroupRoutingPolicy(
      {
        id: target.groupId,
        participationMode: target.participationMode,
        coordinatorBotId: target.coordinatorBotId,
      },
      readJsonColumn(
        GroupRoutingPolicyOverrideSchema,
        target.routingPolicy,
        { table: "chat_groups", column: "routingPolicy", id: target.groupId },
        { fallback: {} },
      ),
    );

    const mentioned = mentionedGroupBotIds({
      text: input.input.text ?? "",
      members: target.members.map((member) => ({ id: member.botId, name: member.name })),
      explicitMentions: botMentionIds(input.input.mentions),
    }).filter((botId) => memberIds.has(botId));
    if (mentioned.length > 0) {
      return { botIds: mentioned, namesNobody: false, policy, decision: "mention", routing: null };
    }
    if (input.input.replyToBotId && memberIds.has(input.input.replyToBotId)) {
      return {
        botIds: [input.input.replyToBotId],
        namesNobody: false,
        policy,
        decision: "reply",
        routing: null,
      };
    }
    if (policy.mode === "mentions") {
      return { botIds: [], namesNobody: false, policy, decision: "mentions", routing: null };
    }
    if (policy.mode === "everyone") {
      return {
        botIds: [...memberIds],
        namesNobody: true,
        policy,
        decision: "everyone",
        routing: null,
      };
    }

    const unavailable = smartRoutingUnavailableReason(policy, runnableBotIds);
    if (unavailable) {
      getLogger().warn("group routing is misconfigured", {
        groupId: target.groupId,
        reason: unavailable,
      });
      return fallbackResult(policy, runnableBotIds, unavailable);
    }
    const coordinator = policy.coordinatorBotId;
    if (!coordinator) return fallbackResult(policy, runnableBotIds, "No default owner is set.");

    try {
      if (
        deps.billingEnabled &&
        !(await memberHasModelAccess(deps.prisma, {
          userId: actor.userId,
          spaceId: actor.spaceId,
        }))
      ) {
        return fallbackResult(
          policy,
          runnableBotIds,
          "The default owner's plan does not allow its model.",
        );
      }
      const [model, rows, bots, vault] = await Promise.all([
        deps.resolveModel({ userId: actor.userId, spaceId: actor.spaceId, botId: coordinator }),
        deps.prisma.message.findMany({
          where: { threadId: target.threadId, role: { in: ["user", "bot"] } },
          orderBy: { seq: "desc" },
          take: policy.historyWindow,
          select: { id: true, role: true, botId: true, blocks: true },
        }),
        deps.prisma.bot.findMany({
          where: { id: { in: [...memberIds] }, spaceId: actor.spaceId },
          select: { id: true, description: true },
        }),
        loadScopeRedactions(deps.prisma, deps.secretStore, {
          userId: actor.userId,
          spaceId: actor.spaceId,
          botId: coordinator,
        }),
      ]);
      const redactions = [
        ...new Set([...deps.redactionSecrets, ...(model.apiKey ? [model.apiKey] : []), ...vault]),
      ];
      const descriptionById = new Map(bots.map((bot) => [bot.id, bot.description]));
      const safeText = redactSecrets(input.input.text ?? "", redactions);
      const safeRecent = recentMessages(rows, target.members).map((message) => ({
        ...message,
        text: redactSecrets(message.text, redactions),
      }));
      const prompt = buildGroupRoutingPrompt({
        groupName: target.groupName,
        policy,
        members: target.members.map((member) => ({
          id: member.botId,
          name: member.name,
          role: member.role,
          description: descriptionById.get(member.botId),
        })),
        recentMessages: safeRecent,
        message: safeText,
      });
      const decision = await runRoutingModel({
        actor,
        target,
        policy,
        coordinator,
        model,
        prompt,
        allowedBotIds: new Set([...runnableBotIds].filter((botId) => memberIds.has(botId))),
      });
      if (!decision) {
        return fallbackResult(
          policy,
          runnableBotIds,
          "The default owner could not choose a reply.",
        );
      }
      const responders = decision.responders;
      if (responders.length === 0 && !decision.expectsReply) {
        return {
          botIds: [],
          namesNobody: false,
          policy,
          decision: "smart",
          routing: { policy, ...decision, responders: [], fallback: false },
        };
      }
      if (responders.length === 0) {
        return fallbackResult(policy, runnableBotIds, "No member was chosen for this message.");
      }
      return {
        botIds: responders.map((responder) => responder.botId),
        namesNobody: false,
        policy,
        decision: "smart",
        routing: { policy, ...decision, fallback: false },
      };
    } catch (error) {
      getLogger().warn("group routing failed", {
        groupId: target.groupId,
        error,
      });
      return fallbackResult(
        policy,
        runnableBotIds,
        "The default owner could not route this message.",
      );
    }
  }

  async function runRoutingModel(input: {
    actor: Actor;
    target: GroupRoutingTarget;
    policy: ResolvedGroupRoutingPolicy;
    coordinator: string;
    model: AgentRunRequest["model"];
    prompt: { instructions: string; prompt: string };
    allowedBotIds: ReadonlySet<string>;
  }): Promise<GroupRoutingDecision | undefined> {
    const id = `group-routing:${randomUUID()}`;
    const stop = new AbortController();
    const budget = deadlineSignal(input.policy.timeoutMs, stop.signal);
    const scope = {
      userId: input.actor.userId,
      spaceId: input.actor.spaceId,
      botId: input.coordinator,
    };
    const onUsage: NonNullable<AgentRunRequest["onUsage"]> = async (event) => {
      await recordUsage(deps.prisma, event, {
        ...scope,
        operationId: id,
        operationKind: "retrieval",
      });
    };
    try {
      for await (const event of deps.runtime.run(
        {
          botId: input.coordinator,
          runId: id,
          threadId: input.target.threadId,
          model: input.model,
          prompt: input.prompt.prompt,
          instructions: input.prompt.instructions,
          history: [],
          tools: [],
          allowSilentEmpty: true,
          usageOperationKind: "retrieval",
          onUsage,
        },
        { ...scope, operationId: id, traceId: id, signal: budget },
      )) {
        if (event.type === "usage" && !event.accounted) await onUsage(event);
        if (event.type === "done") {
          budget.throwIfAborted();
          const decision = parseGroupRoutingDecision(event.text ?? "", {
            allowedBotIds: input.allowedBotIds,
            maxResponders: input.policy.maxResponders,
          });
          if (decision) return decision;
          break;
        }
      }
    } catch (error) {
      getLogger().warn("group routing model call failed", {
        groupId: input.target.groupId,
        error,
      });
    } finally {
      stop.abort();
    }
    return undefined;
  }

  return { route };
}
