import {
  acceptSopStep,
  approveSopStep,
  cancelSopRun,
  rejectSopStep,
  retrySopStep,
  sopDefinitionOf,
  sopDto,
  sopRunDto,
  startSopRun,
} from "@rakazo/adapters";
import type { SopDefinition } from "@rakazo/contracts";
import { ClientError, validateSopDefinition } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import type { RouterContext } from "./context.js";

async function groupMembers(
  prisma: RouterContext["deps"]["prisma"],
  spaceId: string,
  groupId: string | null,
) {
  if (groupId) {
    const group = await prisma.chatGroup.findFirst({
      where: { id: groupId, spaceId, archivedAt: null },
      select: {
        id: true,
        members: {
          where: { bot: { archivedAt: null } },
          select: { botId: true },
          orderBy: { createdAt: "asc" },
        },
      },
    });
    if (!group) throw new ClientError("NOT_FOUND", "Group not found.");
    return group.members.map((member) => member.botId);
  }
  const bots = await prisma.bot.findMany({
    where: { spaceId, archivedAt: null },
    select: { id: true },
  });
  return bots.map((bot) => bot.id);
}

function assertDefinition(definition: SopDefinition, ownerBotIds: readonly string[]): void {
  const issues = validateSopDefinition(definition, {
    allowedOwnerBotIds: new Set(ownerBotIds),
  });
  if (issues.length > 0) {
    throw new ClientError("BAD_REQUEST", issues.map((issue) => issue.message).join(" "));
  }
}

export function sopsRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;

  async function loadSop(spaceId: string, sopId: string) {
    const sop = await deps.prisma.sop.findFirst({
      where: { id: sopId, spaceId, status: { not: "archived" } },
    });
    if (!sop) throw new ClientError("NOT_FOUND", "SOP not found.");
    return sop;
  }

  async function loadRun(spaceId: string, sopRunId: string) {
    const run = await deps.prisma.sopRun.findFirst({
      where: { id: sopRunId, spaceId },
      include: { steps: { orderBy: { startedAt: "asc" } } },
    });
    if (!run) throw new ClientError("NOT_FOUND", "SOP run not found.");
    return run;
  }

  return {
    sops: {
      create: authed.sops.create.handler(async ({ context, input }) => {
        const groupId = input.groupId ?? null;
        const owners = await groupMembers(deps.prisma, context.actor.spaceId, groupId);
        assertDefinition(input.definition, owners);
        const row = await deps.prisma.sop.create({
          data: {
            spaceId: context.actor.spaceId,
            groupId,
            name: input.name,
            description: input.description,
            definition: input.definition as Prisma.InputJsonValue,
            createdByUserId: context.actor.userId,
          },
        });
        return sopDto(row);
      }),
      list: authed.sops.list.handler(async ({ context, input }) => {
        const includeArchived = input?.includeArchived === true;
        const rows = await deps.prisma.sop.findMany({
          where: {
            spaceId: context.actor.spaceId,
            ...(includeArchived ? {} : { status: { not: "archived" } }),
            ...(input?.groupId
              ? { OR: [{ groupId: null }, { groupId: input.groupId }] }
              : { groupId: null }),
          },
          orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
        });
        return rows.map(sopDto);
      }),
      get: authed.sops.get.handler(async ({ context, input }) =>
        sopDto(await loadSop(context.actor.spaceId, input.sopId)),
      ),
      update: authed.sops.update.handler(async ({ context, input }) => {
        const current = await loadSop(context.actor.spaceId, input.sopId);
        if (input.expectedVersion !== undefined && input.expectedVersion !== current.version) {
          throw new ClientError("CONFLICT", "This SOP changed since you opened it.");
        }
        const groupId = input.groupId === undefined ? current.groupId : input.groupId;
        const definition = input.definition ?? sopDefinitionOf(current.definition, current.id);
        const owners = await groupMembers(deps.prisma, context.actor.spaceId, groupId);
        assertDefinition(definition, owners);
        const row = await deps.prisma.sop.update({
          where: { id: current.id },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.groupId !== undefined ? { groupId } : {}),
            ...(input.definition !== undefined
              ? { definition: input.definition as Prisma.InputJsonValue }
              : {}),
            ...(input.definition !== undefined || input.groupId !== undefined
              ? { version: { increment: 1 } }
              : {}),
          },
        });
        return sopDto(row);
      }),
      archive: authed.sops.archive.handler(async ({ context, input }) => {
        const current = await loadSop(context.actor.spaceId, input.sopId);
        await deps.prisma.sop.update({
          where: { id: current.id },
          data: { status: "archived" },
        });
        return { ok: true as const };
      }),
      start: authed.sops.start.handler(async ({ context, input }) =>
        startSopRun(deps, context.actor, input),
      ),
      approve: authed.sops.approve.handler(async ({ context, input }) =>
        approveSopStep(deps, context.actor, input),
      ),
      accept: authed.sops.accept.handler(async ({ context, input }) =>
        acceptSopStep(deps, context.actor, input),
      ),
      reject: authed.sops.reject.handler(async ({ context, input }) =>
        rejectSopStep(deps, context.actor, input),
      ),
      retry: authed.sops.retry.handler(async ({ context, input }) =>
        retrySopStep(deps, context.actor, input),
      ),
      cancel: authed.sops.cancel.handler(async ({ context, input }) =>
        cancelSopRun(deps, context.actor, input),
      ),
      run: authed.sops.run.handler(async ({ context, input }) =>
        sopRunDto(await loadRun(context.actor.spaceId, input.sopRunId)),
      ),
      listRuns: authed.sops.listRuns.handler(async ({ context, input }) => {
        if (!input?.groupId) return [];
        const rows = await deps.prisma.sopRun.findMany({
          where: {
            spaceId: context.actor.spaceId,
            groupId: input.groupId,
            ...(input.status ? { status: input.status } : {}),
          },
          include: { steps: { orderBy: { startedAt: "asc" } } },
          orderBy: [{ startedAt: "desc" }, { id: "asc" }],
        });
        return rows.map(sopRunDto);
      }),
    },
  };
}
