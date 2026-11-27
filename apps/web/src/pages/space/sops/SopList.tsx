import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot, Sop } from "@rakazo/contracts";
import { SOP_HUMAN_OWNER } from "@rakazo/contracts";
import { Button, Spinner, Textarea } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";
import type { SopDraft } from "./SopEditor";
import { SopEditor } from "./SopEditor";
import { SopRunCard } from "./SopRunCard";
import { createSopDefinition } from "./sop-definition";

function SopStatus({ sop }: { sop: Sop }) {
  if (sop.status === "archived") return <Trans>Archived</Trans>;
  return sop.status === "published" ? <Trans>Published</Trans> : <Trans>Draft</Trans>;
}

export function SopList({ groupId, members }: { groupId: string; members: readonly Bot[] }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [showArchived, setShowArchived] = useState(false);
  const listInput = { groupId, ...(showArchived ? { includeArchived: true } : {}) };
  const list = useQuery(queries.sops.list.queryOptions({ input: listInput }));
  const runs = useQuery(queries.sops.listRuns.queryOptions({ input: { groupId } }));
  const [draft, setDraft] = useState<SopDraft | null>(null);
  const [starting, setStarting] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const listKey = queries.sops.list.queryKey({ input: listInput });
  const runsKey = queries.sops.listRuns.queryKey({ input: { groupId } });

  const save = useSave({
    save: async (next: SopDraft, client) =>
      next.sopId
        ? client.sops.update({
            sopId: next.sopId,
            name: next.name,
            description: next.description,
            definition: next.definition,
            ...(next.version === undefined ? {} : { expectedVersion: next.version }),
          })
        : client.sops.create({
            name: next.name,
            description: next.description,
            groupId,
            definition: next.definition,
          }),
    stale: [listKey],
    onSaved: () => setDraft(null),
  });
  const start = useSave({
    save: async (input: { sopId: string; message: string }, client) => {
      await client.sops.start({
        sopId: input.sopId,
        groupId,
        message: input.message,
      });
    },
    stale: [runsKey, listKey],
    onSaved: () => {
      setStarting(null);
      setMessage("");
    },
  });
  const archive = useSave({
    save: async (sopId: string, client) => {
      await client.sops.archive({ sopId });
    },
    stale: [listKey, runsKey],
    onSaved: () => {
      setArchiveError(null);
      setDraft(null);
    },
    onFailed: (failure) => setArchiveError(errorText(failure, t`Could not archive this flow.`)),
  });

  const rows = useMemo(() => list.data ?? [], [list.data]);
  const openRuns = useMemo(() => {
    const bySop = new Set(rows.map((sop) => sop.id));
    return [...(runs.data ?? [])]
      .filter(
        (run) =>
          bySop.has(run.sopId) && (run.status === "running" || run.status === "waiting_human"),
      )
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
      .slice(0, 5);
  }, [rows, runs.data]);
  const loadError = list.error
    ? errorText(list.error, t`Could not load flows.`)
    : runs.error
      ? errorText(runs.error, t`Could not load flow runs.`)
      : null;

  if (draft) {
    return (
      <SopEditor
        draft={draft}
        members={members}
        pending={save.pending || archive.pending}
        error={save.error ? errorText(save.error, t`Could not save this flow.`) : archiveError}
        onSave={(next) => save.run(next)}
        onArchive={draft.sopId ? () => archive.run(draft.sopId!) : undefined}
        onCancel={() => {
          save.reset();
          setArchiveError(null);
          setDraft(null);
        }}
      />
    );
  }

  return (
    <div className="space-y-5" data-testid="sop-list">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-body font-medium text-foreground">
            <Trans>Flows</Trans>
          </h3>
          <p className="mt-1 text-body-sm text-muted-foreground">
            <Trans>Standard steps this group runs, with a person at every approval gate.</Trans>
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="text"
            className="font-normal"
            aria-pressed={showArchived}
            onClick={() => setShowArchived((current) => !current)}
          >
            {showArchived ? <Trans>Hide archived</Trans> : <Trans>Show archived</Trans>}
          </Button>
          <Button
            onClick={() =>
              setDraft({
                name: "",
                description: "",
                definition: createSopDefinition(members[0]?.id ?? SOP_HUMAN_OWNER),
              })
            }
          >
            <Trans>New flow</Trans>
          </Button>
        </div>
      </div>
      {list.isPending ? (
        <div className="flex justify-center py-6">
          <Spinner />
        </div>
      ) : loadError ? (
        <p role="alert" className="text-body-sm text-destructive">
          {loadError}
        </p>
      ) : rows.length === 0 ? (
        <p className="text-body-sm text-muted-foreground">
          <Trans>No flows yet. Create one to give this group a standard way to work.</Trans>
        </p>
      ) : (
        <ul className="space-y-3">
          {rows.map((sop) => (
            <li key={sop.id} className="rounded-xl border border-border p-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-body text-foreground" dir="auto">
                    {sop.name}
                  </p>
                  {sop.description ? (
                    <p className="mt-0.5 text-body-sm text-muted-foreground" dir="auto">
                      {sop.description}
                    </p>
                  ) : null}
                </div>
                <span className="shrink-0 text-body-sm text-muted-foreground">
                  <SopStatus sop={sop} />
                </span>
              </div>
              {sop.status === "archived" ? null : (
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button
                    variant="text"
                    className="font-normal"
                    onClick={() =>
                      setDraft({
                        sopId: sop.id,
                        version: sop.version,
                        name: sop.name,
                        description: sop.description,
                        definition: sop.definition,
                      })
                    }
                  >
                    <Trans>Edit</Trans>
                  </Button>
                  <Button
                    variant="text"
                    className="font-normal"
                    onClick={() => {
                      setStarting((current) => (current === sop.id ? null : sop.id));
                      setMessage("");
                    }}
                  >
                    {starting === sop.id ? <Trans>Close</Trans> : <Trans>Start</Trans>}
                  </Button>
                </div>
              )}
              {starting === sop.id && sop.status !== "archived" ? (
                <div className="mt-3 space-y-2">
                  <Textarea
                    aria-label={t`What needs doing`}
                    value={message}
                    rows={3}
                    onChange={(event) => setMessage(event.target.value)}
                    placeholder={t`Describe the request this flow should handle.`}
                    disabled={start.pending}
                  />
                  <Button
                    disabled={start.pending || !message.trim()}
                    onClick={() => start.run({ sopId: sop.id, message: message.trim() })}
                  >
                    {start.pending ? <Trans>Starting…</Trans> : <Trans>Start flow</Trans>}
                  </Button>
                  {start.error ? (
                    <p role="alert" className="text-body-sm text-destructive">
                      {errorText(start.error, t`Could not start this flow.`)}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {openRuns.length > 0 ? (
        <section className="space-y-3" aria-label={t`Active flows`}>
          <h4 className="text-body-sm font-medium text-muted-foreground">
            <Trans>Active flows</Trans>
          </h4>
          {openRuns.map((run) => (
            <SopRunCard key={run.id} run={run} members={members} />
          ))}
        </section>
      ) : null}
    </div>
  );
}
