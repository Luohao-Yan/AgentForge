import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id } from "../ids.js";
import {
  SOP_NAME_MAX,
  SopDefinitionSchema,
  SopNodeSchema,
  SopRunSchema,
  SopSchema,
} from "./definition.js";

const sopName = z.string().trim().min(1).max(SOP_NAME_MAX);
const sopDescription = z.string().max(2_000);

export const sopsRpc = {
  sops: {
    create: oc
      .input(
        z.object({
          name: sopName,
          description: sopDescription.default(""),
          groupId: Id.nullable().optional(),
          definition: SopDefinitionSchema,
        }),
      )
      .output(SopSchema),
    list: oc
      .input(
        z
          .object({
            groupId: Id.optional(),
            /** Archived definitions are history; ask for them explicitly. */
            includeArchived: z.boolean().optional(),
          })
          .optional(),
      )
      .output(z.array(SopSchema)),
    get: oc.input(z.object({ sopId: Id })).output(SopSchema),
    update: oc
      .input(
        z.object({
          sopId: Id,
          name: sopName.optional(),
          description: sopDescription.optional(),
          groupId: Id.nullable().optional(),
          definition: SopDefinitionSchema.optional(),
          expectedVersion: z.number().int().nonnegative().optional(),
        }),
      )
      .output(SopSchema),
    archive: oc.input(z.object({ sopId: Id })).output(z.object({ ok: z.literal(true) })),
    start: oc
      .input(
        z.object({
          sopId: Id,
          groupId: Id,
          /** The user's request that starts the process. */
          message: z.string().trim().min(1).max(8_000),
        }),
      )
      .output(SopRunSchema),
    approve: oc
      .input(z.object({ sopRunId: Id, branchId: z.string().min(1).optional() }))
      .output(SopRunSchema),
    /** Accepts a bot stage that ended without a completion report. */
    accept: oc
      .input(z.object({ sopRunId: Id, branchId: z.string().min(1).optional() }))
      .output(SopRunSchema),
    reject: oc
      .input(z.object({ sopRunId: Id, reason: z.string().trim().min(1).max(2_000) }))
      .output(SopRunSchema),
    /** Starts the current stage again after it timed out or ended without a report. */
    retry: oc.input(z.object({ sopRunId: Id })).output(SopRunSchema),
    cancel: oc.input(z.object({ sopRunId: Id })).output(SopRunSchema),
    run: oc.input(z.object({ sopRunId: Id })).output(SopRunSchema),
    listRuns: oc
      .input(z.object({ groupId: Id, status: z.string().optional() }).optional())
      .output(z.array(SopRunSchema)),
  },
};

export const sopsNodeSchema = SopNodeSchema;
