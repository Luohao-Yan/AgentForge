import type { GroupRoutingPolicyOverride, ResolvedGroupRoutingPolicy } from "@rakazo/contracts";
import {
  GROUP_ROUTING_DEFAULTS,
  GroupRoutingModeSchema,
  ResolvedGroupRoutingPolicySchema,
} from "@rakazo/contracts";

/** The group columns the policy is resolved from, before the JSON override is applied. */
export type GroupRoutingPolicySource = {
  id: string;
  participationMode: string;
  coordinatorBotId: string | null;
};

/** Merge the shared defaults, the group's stored override, and its mode and fallback member. */
export function mergeGroupRoutingPolicy(
  source: GroupRoutingPolicySource,
  override: GroupRoutingPolicyOverride = {},
): ResolvedGroupRoutingPolicy {
  const mode = GroupRoutingModeSchema.safeParse(source.participationMode);
  return ResolvedGroupRoutingPolicySchema.parse({
    ...GROUP_ROUTING_DEFAULTS,
    ...override,
    mode: mode.success ? mode.data : "mentions",
    coordinatorBotId: source.coordinatorBotId,
  });
}

/**
 * Smart replies need a default owner that is a group member with a runnable model.
 * Returns the reason smart is unavailable, or undefined when it can run.
 */
export function smartRoutingUnavailableReason(
  policy: ResolvedGroupRoutingPolicy,
  runnableBotIds: ReadonlySet<string>,
): string | undefined {
  if (policy.mode !== "smart") return undefined;
  if (!policy.coordinatorBotId) return "Choose a default owner before turning on smart replies.";
  if (!runnableBotIds.has(policy.coordinatorBotId)) {
    return "The default owner needs a connected model.";
  }
  return undefined;
}
