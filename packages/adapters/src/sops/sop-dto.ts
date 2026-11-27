import type { Sop, SopDefinition, SopRun, SopStepRun } from "@rakazo/contracts";
import {
  SopDefinitionSchema,
  SopRunStatusSchema,
  SopStatusSchema,
  SopStepStatusSchema,
} from "@rakazo/contracts";
import { readJsonColumn } from "@rakazo/db";
import * as z from "zod";

const PathArray = z.array(z.string());

type SopRow = {
  id: string;
  spaceId: string;
  groupId: string | null;
  name: string;
  description: string;
  definition: unknown;
  version: number;
  status: string;
  createdByUserId: string;
  createdAt: Date;
  updatedAt: Date;
};

type SopStepRunRow = {
  id: string;
  sopRunId: string;
  stepId: string;
  branchId: string | null;
  botId: string | null;
  runId: string | null;
  status: string;
  startedAt: Date | null;
  completedAt: Date | null;
};

type SopRunRow = {
  id: string;
  sopId: string;
  spaceId: string;
  groupId: string;
  threadId: string;
  userId: string;
  status: string;
  currentStepId: string | null;
  definition: unknown;
  path: unknown;
  startedAt: Date;
  completedAt: Date | null;
  steps: SopStepRunRow[];
};

export function sopDefinitionOf(value: unknown, id: string, table = "sops"): SopDefinition {
  return readJsonColumn(SopDefinitionSchema, value, { table, column: "definition", id }, "reject");
}

export function sopDto(row: SopRow): Sop {
  return {
    id: row.id,
    spaceId: row.spaceId,
    groupId: row.groupId,
    name: row.name,
    description: row.description,
    definition: sopDefinitionOf(row.definition, row.id),
    version: row.version,
    status: SopStatusSchema.parse(row.status),
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function sopStepRunDto(row: SopStepRunRow): SopStepRun {
  return {
    id: row.id,
    sopRunId: row.sopRunId,
    stepId: row.stepId,
    branchId: row.branchId,
    botId: row.botId,
    runId: row.runId,
    status: SopStepStatusSchema.parse(row.status),
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

export function sopRunDto(row: SopRunRow): SopRun {
  return {
    id: row.id,
    sopId: row.sopId,
    spaceId: row.spaceId,
    groupId: row.groupId,
    threadId: row.threadId,
    userId: row.userId,
    status: SopRunStatusSchema.parse(row.status),
    currentStepId: row.currentStepId,
    definition: sopDefinitionOf(row.definition, row.id, "sop_runs"),
    path: readJsonColumn(
      PathArray,
      row.path,
      { table: "sop_runs", column: "path", id: row.id },
      { fallback: [] },
    ),
    startedAt: row.startedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    steps: row.steps.map(sopStepRunDto),
  };
}

/** Summary and artifacts a completed stage reported. */
export function sopStepOutput(
  value: unknown,
  id: string,
): {
  summary: string;
  artifacts: string[];
} {
  const output = readJsonColumn(
    z.object({ summary: z.string().optional(), artifacts: z.array(z.string()).optional() }),
    value,
    { table: "sop_step_runs", column: "output", id },
    { fallback: {} },
  );
  return { summary: output.summary ?? "", artifacts: output.artifacts ?? [] };
}

export function sopRunContext(value: unknown, id: string): { request: string } {
  const context = readJsonColumn(
    z.object({ request: z.string().optional() }),
    value,
    { table: "sop_runs", column: "context", id },
    { fallback: {} },
  );
  return { request: context.request ?? "" };
}
