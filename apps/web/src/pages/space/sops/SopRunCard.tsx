import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot, SopRun, SopRunStatus } from "@rakazo/contracts";
import { Button, Field, FieldGroup, FieldLabel, Input, OptionSelect } from "@rakazo/ui-web";
import { useId, useState } from "react";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";
import { sopNodeLabel, sopOwnerLabel } from "./sop-definition";

function RunStatus({ status }: { status: SopRunStatus }) {
  switch (status) {
    case "running":
      return <Trans>Running</Trans>;
    case "waiting_human":
      return <Trans>Needs you</Trans>;
    case "completed":
      return <Trans>Completed</Trans>;
    case "cancelled":
      return <Trans>Cancelled</Trans>;
    case "failed":
      return <Trans>Failed</Trans>;
  }
}

export function SopRunCard({ run, members }: { run: SopRun; members: readonly Bot[] }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const branchId = useId();
  const reasonId = useId();
  const [branch, setBranch] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const node = run.definition.nodes.find((candidate) => candidate.id === run.currentStepId);
  const step = run.steps.find((candidate) => candidate.stepId === run.currentStepId);
  const stale = [
    queries.sops.listRuns.queryKey({ input: { groupId: run.groupId } }),
    queries.sops.list.queryKey({ input: { groupId: run.groupId } }),
  ];
  const approve = useSave({
    save: async (branchId: string | undefined, client) => {
      await client.sops.approve({ sopRunId: run.id, ...(branchId ? { branchId } : {}) });
    },
    stale,
  });
  const accept = useSave({
    save: async (branchId: string | undefined, client) => {
      await client.sops.accept({ sopRunId: run.id, ...(branchId ? { branchId } : {}) });
    },
    stale,
  });
  const reject = useSave({
    save: async (input: { reason: string }, client) => {
      await client.sops.reject({ sopRunId: run.id, reason: input.reason });
    },
    stale,
  });
  const retry = useSave({
    save: async (_input, client) => {
      await client.sops.retry({ sopRunId: run.id });
    },
    stale,
  });
  const cancel = useSave({
    save: async (_input, client) => {
      await client.sops.cancel({ sopRunId: run.id });
    },
    stale,
  });
  const pending =
    approve.pending || accept.pending || reject.pending || retry.pending || cancel.pending;
  const error = approve.error ?? accept.error ?? reject.error ?? retry.error ?? cancel.error;
  const needsBranch = Boolean(node && node.branches.length > 0);
  const selectedBranch = branch ?? node?.branches[0]?.id ?? null;
  const humanGate = step?.status === "waiting_human";
  const needsReview = step?.status === "needs_review";
  const timedOut = step?.status === "timed_out";

  if (!node) return null;
  return (
    <article
      className="rounded-xl border border-border p-3"
      data-testid={`sop-run-${run.id}`}
      aria-label={t`Flow stage: ${node.name}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-body text-foreground" dir="auto">
            {node.name}
          </p>
          <p className="mt-0.5 text-body-sm text-muted-foreground">
            {sopOwnerLabel(members, node.ownerBotId)}
          </p>
        </div>
        <span className="shrink-0 text-body-sm text-muted-foreground" aria-live="polite">
          <RunStatus status={run.status} />
        </span>
      </div>
      <p className="mt-2 text-body-sm text-muted-foreground" dir="auto">
        {run.path.map((stepId) => sopNodeLabel(run.definition, stepId, stepId)).join(" → ")}
      </p>
      {humanGate || needsReview || timedOut ? (
        <div className="mt-2 space-y-1">
          <p className="text-body-sm text-foreground" dir="auto">
            {node.instruction}
          </p>
          <p className="text-body-sm text-muted-foreground" dir="auto">
            <Trans>Done when: {node.doneWhen}</Trans>
          </p>
        </div>
      ) : null}
      {humanGate ? (
        <FieldGroup className="mt-3">
          {needsBranch ? (
            <Field>
              <FieldLabel htmlFor={branchId}>
                <Trans>Outcome</Trans>
              </FieldLabel>
              <OptionSelect
                id={branchId}
                value={selectedBranch}
                options={node.branches.map((candidate) => ({
                  value: candidate.id,
                  label: candidate.when,
                }))}
                onValueChange={setBranch}
                disabled={pending}
                required
              />
            </Field>
          ) : null}
          <Field>
            <FieldLabel htmlFor={reasonId}>
              <Trans>Reason when returning</Trans>
            </FieldLabel>
            <Input
              id={reasonId}
              aria-label={t`Reason when returning`}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              disabled={pending}
            />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={pending || (needsBranch && !selectedBranch)}
              onClick={() => approve.run(selectedBranch ?? undefined)}
            >
              <Trans>Approve</Trans>
            </Button>
            <Button
              variant="destructive"
              disabled={pending || !reason.trim()}
              onClick={() => reject.run({ reason: reason.trim() })}
            >
              <Trans>Return</Trans>
            </Button>
          </div>
        </FieldGroup>
      ) : null}
      {needsReview ? (
        <FieldGroup className="mt-3">
          {needsBranch ? (
            <Field>
              <FieldLabel htmlFor={branchId}>
                <Trans>Outcome</Trans>
              </FieldLabel>
              <OptionSelect
                id={branchId}
                value={selectedBranch}
                options={node.branches.map((candidate) => ({
                  value: candidate.id,
                  label: candidate.when,
                }))}
                onValueChange={setBranch}
                disabled={pending}
                required
              />
            </Field>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={pending || (needsBranch && !selectedBranch)}
              onClick={() => accept.run(selectedBranch ?? undefined)}
            >
              <Trans>Accept</Trans>
            </Button>
            <Button variant="outline" disabled={pending} onClick={() => retry.run()}>
              <Trans>Run this stage again</Trans>
            </Button>
          </div>
        </FieldGroup>
      ) : null}
      {timedOut ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button disabled={pending} onClick={() => retry.run()}>
            <Trans>Run this stage again</Trans>
          </Button>
        </div>
      ) : null}
      {run.status === "running" || run.status === "waiting_human" ? (
        <Button
          variant="text"
          className="mt-3 font-normal text-destructive"
          disabled={pending}
          onClick={() => cancel.run()}
        >
          <Trans>Cancel flow</Trans>
        </Button>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-body-sm text-destructive">
          {errorText(error, t`Could not update this flow.`)}
        </p>
      ) : null}
    </article>
  );
}
