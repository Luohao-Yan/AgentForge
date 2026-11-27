import type { GroupRoutingDecision, GroupRoutingPolicy } from "@rakazo/contracts";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  GROUP_MEMBER_ROLE_MAX_LENGTH,
  GroupRoutingDecisionSchema,
} from "@rakazo/contracts";
import { truncatePlainText } from "../messages/markdown-plain.js";
import { escapePromptData } from "../primitives/prompt-data.js";

export type GroupRoutingMember = {
  id: string;
  name: string;
  role?: string;
  description?: string;
};

export type GroupRoutingRecentMessage = {
  author: string;
  text: string;
};

function escapeField(value: string): string {
  return escapePromptData(value).replaceAll("\r", "\\r").replaceAll("\n", "\\n");
}

function memberLine(member: GroupRoutingMember): string {
  const name = escapeField(member.name.trim());
  const role = member.role?.trim();
  const description = member.description?.trim();
  return [
    `- ${name} (id: ${member.id})`,
    role ? ` [role: ${escapeField(truncatePlainText(role, GROUP_MEMBER_ROLE_MAX_LENGTH))}]` : "",
    description
      ? `: ${escapeField(truncatePlainText(description, BOT_DESCRIPTION_MAX_LENGTH))}`
      : "",
  ].join("");
}

function recentLine(message: GroupRoutingRecentMessage): string {
  return `[${escapeField(message.author.trim() || "User")}]: ${escapeField(message.text)}`;
}

/**
 * One routing call per unaddressed group message. The roster and rules are the cached prefix;
 * the recent messages and the new message are the only per-request content.
 */
export function buildGroupRoutingPrompt(input: {
  groupName: string;
  policy: GroupRoutingPolicy;
  members: readonly GroupRoutingMember[];
  recentMessages: readonly GroupRoutingRecentMessage[];
  message: string;
}): { instructions: string; prompt: string } {
  const name = escapeField(input.groupName.trim());
  return {
    instructions: [
      `You route one message in the group chat "${name}".`,
      "Choose which group members, if any, should answer it.",
      "Rules:",
      "- Answer when the message is for a member's stated role or description.",
      "- A question or request must have at least one responder. If no member fits, leave responders empty and set expectsReply true; the system will use the default owner.",
      "- Chatter, thanks, and FYI may have no responders and expectsReply false.",
      "- Do not pick a member who already answered the same point.",
      `- At most ${input.policy.maxResponders} responders. Prefer one. Use more only for clearly separate parts.`,
      "- Use only member ids from the roster. Return only JSON.",
      'Output shape: {"intent":"question|request|chatter|fyi|multi_part","responders":[{"botId":"...","reason":"..."}],"expectsReply":true}',
      "<group_members>",
      ...input.members.map(memberLine),
      "</group_members>",
    ].join("\n"),
    prompt: [
      `Recent messages (${Math.max(0, Math.min(input.policy.historyWindow, input.recentMessages.length))} most recent):`,
      ...input.recentMessages.map(recentLine),
      "",
      "New message:",
      recentLine({ author: "User", text: input.message }),
    ].join("\n"),
  };
}

/** Parse the model's JSON, keeping only known members and the configured number of responders. */
export function parseGroupRoutingDecision(
  text: string,
  options: { allowedBotIds: ReadonlySet<string>; maxResponders: number },
): GroupRoutingDecision | undefined {
  const trimmed = text.trim();
  const body = /^```(?:json)?\s+([\s\S]*?)\s*```$/i.exec(trimmed)?.[1] ?? trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const result = GroupRoutingDecisionSchema.safeParse(parsed);
  if (!result.success) return undefined;
  const seen = new Set<string>();
  const responders: GroupRoutingDecision["responders"] = [];
  for (const responder of result.data.responders) {
    if (!options.allowedBotIds.has(responder.botId) || seen.has(responder.botId)) continue;
    seen.add(responder.botId);
    responders.push(responder);
    if (responders.length >= options.maxResponders) break;
  }
  return { ...result.data, responders };
}
