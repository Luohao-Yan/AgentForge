import type { SopRunStatus, SopStepStatus } from "@rakazo/contracts";
import { SOP_HUMAN_OWNER } from "@rakazo/contracts";
import type { SopNode } from "@rakazo/contracts";

const STEP_TRANSITIONS: Record<SopStepStatus, readonly SopStepStatus[]> = {
  pending: ["running", "cancelled"],
  running: ["completed", "needs_review", "timed_out", "cancelled"],
  waiting_human: ["completed", "rejected", "cancelled"],
  completed: [],
  rejected: ["running", "cancelled"],
  needs_review: ["completed", "running", "cancelled"],
  timed_out: ["running", "cancelled"],
  cancelled: [],
};

export function canTransitionSopStep(from: SopStepStatus, to: SopStepStatus): boolean {
  return STEP_TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertSopStepTransition(from: SopStepStatus, to: SopStepStatus): void {
  if (!canTransitionSopStep(from, to)) {
    throw new Error(`Illegal SOP step transition ${from} -> ${to}.`);
  }
}

const RUN_TRANSITIONS: Record<SopRunStatus, readonly SopRunStatus[]> = {
  running: ["waiting_human", "completed", "cancelled", "failed"],
  waiting_human: ["running", "completed", "cancelled", "failed"],
  completed: [],
  cancelled: [],
  failed: [],
};

export function canTransitionSopRun(from: SopRunStatus, to: SopRunStatus): boolean {
  return RUN_TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertSopRunTransition(from: SopRunStatus, to: SopRunStatus): void {
  if (!canTransitionSopRun(from, to)) {
    throw new Error(`Illegal SOP run transition ${from} -> ${to}.`);
  }
}

export function sopNodeIsHuman(node: Pick<SopNode, "ownerBotId">): boolean {
  return node.ownerBotId === SOP_HUMAN_OWNER;
}

/** Rejecting a stage returns the run to the node before it. */
export function sopPathAfterReject(path: readonly string[]): string[] {
  return path.slice(0, -1);
}
