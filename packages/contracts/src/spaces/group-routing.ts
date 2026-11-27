import * as z from "zod";
import { Id } from "../ids.js";

export const GroupRoutingModeSchema = z.enum(["smart", "mentions", "everyone"]);
export type GroupRoutingMode = z.infer<typeof GroupRoutingModeSchema>;

export const GROUP_ROUTING_MAX_RESPONDERS = 10;
export const GROUP_ROUTING_MAX_HISTORY = 100;
export const GROUP_ROUTING_MIN_TIMEOUT_MS = 1_000;
export const GROUP_ROUTING_MAX_TIMEOUT_MS = 60_000;
export const GROUP_ROUTING_MAX_GUIDANCE_LENGTH = 2_000;
/** The most recent-message text one routing call reads, in characters. */
export const GROUP_ROUTING_MAX_CONTEXT_CHARS = 8_000;

/** The knobs a group can override; every value has a shared default. */
export const GroupRoutingPolicySchema = z.object({
  maxResponders: z.number().int().min(1).max(GROUP_ROUTING_MAX_RESPONDERS),
  historyWindow: z.number().int().min(0).max(GROUP_ROUTING_MAX_HISTORY),
  timeoutMs: z.number().int().min(GROUP_ROUTING_MIN_TIMEOUT_MS).max(GROUP_ROUTING_MAX_TIMEOUT_MS),
  fallback: z.enum(["coordinator", "silence"]),
  guidance: z.string().max(GROUP_ROUTING_MAX_GUIDANCE_LENGTH),
});
export type GroupRoutingPolicy = z.infer<typeof GroupRoutingPolicySchema>;

/** Stored overrides; every field is optional so older rows keep the shared defaults. */
export const GroupRoutingPolicyOverrideSchema = GroupRoutingPolicySchema.partial();
export type GroupRoutingPolicyOverride = z.infer<typeof GroupRoutingPolicyOverrideSchema>;

/** The full policy a routing decision ran under, including the mode and fallback member. */
export const ResolvedGroupRoutingPolicySchema = GroupRoutingPolicySchema.extend({
  mode: GroupRoutingModeSchema,
  coordinatorBotId: Id.nullable(),
});
export type ResolvedGroupRoutingPolicy = z.infer<typeof ResolvedGroupRoutingPolicySchema>;

export const GROUP_ROUTING_DEFAULTS = {
  mode: "smart",
  coordinatorBotId: null,
  maxResponders: 1,
  historyWindow: 20,
  timeoutMs: 15_000,
  fallback: "coordinator",
  guidance: "",
} as const satisfies ResolvedGroupRoutingPolicy;

export const GroupRoutingIntentSchema = z.enum([
  "question",
  "request",
  "chatter",
  "fyi",
  "multi_part",
]);
export type GroupRoutingIntent = z.infer<typeof GroupRoutingIntentSchema>;

export const GroupRoutingResponderSchema = z.object({
  botId: Id,
  reason: z.string().max(500),
});
export type GroupRoutingResponder = z.infer<typeof GroupRoutingResponderSchema>;

/** The model's structured routing answer. */
export const GroupRoutingDecisionSchema = z.object({
  intent: GroupRoutingIntentSchema,
  responders: z.array(GroupRoutingResponderSchema).max(GROUP_ROUTING_MAX_RESPONDERS),
  expectsReply: z.boolean(),
});
export type GroupRoutingDecision = z.infer<typeof GroupRoutingDecisionSchema>;

/** What `Message.routing` stores: the decision plus the policy it was made under. */
export const GroupMessageRoutingSchema = z.object({
  policy: ResolvedGroupRoutingPolicySchema,
  intent: GroupRoutingIntentSchema,
  responders: z.array(GroupRoutingResponderSchema),
  expectsReply: z.boolean(),
  fallback: z.boolean(),
});
export type GroupMessageRouting = z.infer<typeof GroupMessageRoutingSchema>;
