import * as z from "zod";
import { BotAvatarSetSchema } from "../bots/bot-avatar.js";
import { Id } from "../ids.js";
import { ThreadMessageSchema } from "../threads/thread-message.js";
import {
  GroupRoutingModeSchema,
  GroupRoutingPolicyOverrideSchema,
  ResolvedGroupRoutingPolicySchema,
} from "./group-routing.js";

export const GroupMemberSchema = z.object({
  botId: Id,
  name: z.string(),
  color: z.string(),
  avatarSet: BotAvatarSetSchema.optional(),
  /** What this bot handles inside this group. Empty when the group never set one. */
  role: z.string().optional(),
  status: z.string().optional(),
});
export type GroupMember = z.infer<typeof GroupMemberSchema>;

export const GROUP_MEMBER_MIN = 2;
export const GROUP_MEMBER_MAX = 10;
export const GROUP_NAME_MAX_LENGTH = 80;
export const GROUP_MEMBER_ROLE_MAX_LENGTH = 200;

/** Per-bot responsibilities inside one group, keyed by bot id. */
export const GroupRolesSchema = z.record(Id, z.string().trim().max(GROUP_MEMBER_ROLE_MAX_LENGTH));
export type GroupRoles = z.infer<typeof GroupRolesSchema>;

/** Preserve pick order and the group name limit without splitting a surrogate pair. */
export function defaultGroupName(names: readonly string[]): string {
  const value = names.join(", ").trim().slice(0, GROUP_NAME_MAX_LENGTH);
  const last = value.charCodeAt(value.length - 1);
  return (last >= 0xd800 && last <= 0xdbff ? value.slice(0, -1) : value).trim();
}

export const GroupSchema = z.object({
  id: Id,
  spaceId: Id,
  name: z.string(),
  pinned: z.boolean(),
  sectionId: Id.nullable(),
  archivedAt: z.string().nullable(),
  members: z.array(GroupMemberSchema),
  participationMode: GroupRoutingModeSchema,
  coordinatorBotId: Id.nullable(),
  routingPolicy: ResolvedGroupRoutingPolicySchema,
  threadId: Id,
  preview: z.string(),
  unread: z.boolean(),
  /** Hidden from the viewer's chat list until then; past, the chat has just woken. */
  snoozedUntil: z.string().nullable().optional(),
  updatedAt: z.string(),
  createdAt: z.string(),
});
export type Group = z.infer<typeof GroupSchema>;

const GroupBotIds = z
  .array(Id)
  .min(GROUP_MEMBER_MIN)
  .max(GROUP_MEMBER_MAX)
  .refine((ids) => new Set(ids).size === ids.length, { error: "botIds must be distinct" });

export const CreateGroupInput = z.object({
  name: z.string().trim().min(1).max(GROUP_NAME_MAX_LENGTH),
  botIds: GroupBotIds,
  roles: GroupRolesSchema.optional(),
  participationMode: GroupRoutingModeSchema.optional(),
  coordinatorBotId: Id.nullable().optional(),
  routingPolicy: GroupRoutingPolicyOverrideSchema.optional(),
});
export type CreateGroupInput = z.infer<typeof CreateGroupInput>;

export const UpdateGroupInput = z.object({
  groupId: Id,
  name: z.string().trim().min(1).max(GROUP_NAME_MAX_LENGTH).optional(),
  botIds: GroupBotIds.optional(),
  roles: GroupRolesSchema.optional(),
  participationMode: GroupRoutingModeSchema.optional(),
  coordinatorBotId: Id.nullable().optional(),
  routingPolicy: GroupRoutingPolicyOverrideSchema.optional(),
  /** Reject a membership replacement when another client changed the active roster. */
  expectedBotIds: z.array(Id).max(GROUP_MEMBER_MAX).optional(),
  pinned: z.boolean().optional(),
  sectionId: Id.nullable().optional(),
});
export type UpdateGroupInput = z.infer<typeof UpdateGroupInput>;

export const GroupDetailSchema = GroupSchema.extend({
  messages: z.array(ThreadMessageSchema).optional(),
});
