import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot, SopBranch, SopDefinition, SopNode } from "@rakazo/contracts";
import {
  SOP_BRANCH_WHEN_MAX,
  SOP_DONE_WHEN_MAX,
  SOP_HUMAN_OWNER,
  SOP_INSTRUCTION_MAX,
  SOP_NAME_MAX,
  SOP_NODE_NAME_MAX,
} from "@rakazo/contracts";
import {
  Button,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
  Textarea,
} from "@rakazo/ui-web";
import { ArrowDown, ArrowUp, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import {
  addSopBranch,
  addSopChild,
  layoutSopTree,
  moveSopNode,
  removeSopBranch,
  removeSopNode,
  sopEditorIssues,
  sopOwnerOptions,
  updateSopBranch,
  updateSopNode,
} from "./sop-definition";

export type SopDraft = {
  sopId?: string;
  version?: number;
  name: string;
  description: string;
  definition: SopDefinition;
};

function StageCard({
  node,
  index,
  definition,
  members,
  onChange,
  onUpdateBranch,
  onRemove,
  onMove,
  onAddChild,
  onAddBranch,
  onRemoveBranch,
  disabled,
}: {
  node: SopNode;
  index: number;
  definition: SopDefinition;
  members: readonly Bot[];
  onChange: (patch: Partial<Omit<SopNode, "id">>) => void;
  onUpdateBranch: (branchId: string, patch: Partial<Omit<SopBranch, "id">>) => void;
  onRemove: () => void;
  onMove: (direction: -1 | 1) => void;
  onAddChild: () => void;
  onAddBranch: () => void;
  onRemoveBranch: (branchId: string) => void;
  disabled: boolean;
}) {
  const { t } = useLingui();
  const nameId = useId();
  const ownerId = useId();
  const instructionId = useId();
  const doneWhenId = useId();
  const ownerOptions = sopOwnerOptions(members);
  const nextOptions = definition.nodes
    .filter((candidate) => candidate.id !== node.id)
    .map((candidate) => ({ value: candidate.id, label: candidate.name || candidate.id }));
  return (
    <article
      className="rounded-xl border border-border p-3"
      data-testid={`sop-stage-${node.id}`}
      aria-label={t`Stage ${index + 1}: ${node.name || t`Untitled stage`}`}
    >
      <div className="flex items-center gap-2">
        <span className="shrink-0 text-body-sm text-muted-foreground">{index + 1}</span>
        <Input
          aria-label={t`Stage name`}
          value={node.name}
          maxLength={SOP_NODE_NAME_MAX}
          onChange={(event) => onChange({ name: event.target.value })}
          disabled={disabled}
        />
      </div>
      <FieldGroup className="mt-3">
        <Field>
          <FieldLabel htmlFor={ownerId}>
            <Trans>Stage owner</Trans>
          </FieldLabel>
          <OptionSelect
            id={ownerId}
            value={node.ownerBotId}
            options={ownerOptions}
            onValueChange={(ownerBotId) => onChange({ ownerBotId })}
            disabled={disabled}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={instructionId}>
            <Trans>What this stage does</Trans>
          </FieldLabel>
          <Textarea
            id={instructionId}
            value={node.instruction}
            maxLength={SOP_INSTRUCTION_MAX}
            rows={3}
            onChange={(event) => onChange({ instruction: event.target.value })}
            disabled={disabled}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={doneWhenId}>
            <Trans>Done when</Trans>
          </FieldLabel>
          <Input
            id={doneWhenId}
            aria-label={t`Done when`}
            value={node.doneWhen}
            maxLength={SOP_DONE_WHEN_MAX}
            onChange={(event) => onChange({ doneWhen: event.target.value })}
            disabled={disabled}
          />
        </Field>
      </FieldGroup>
      <div className="mt-3 space-y-2">
        {node.branches.map((branch) => (
          <div key={branch.id} className="flex flex-wrap items-center gap-2">
            <Input
              aria-label={t`Branch outcome`}
              value={branch.when}
              maxLength={SOP_BRANCH_WHEN_MAX}
              onChange={(event) => onUpdateBranch(branch.id, { when: event.target.value })}
              disabled={disabled}
            />
            <span aria-hidden className="text-muted-foreground">
              →
            </span>
            <OptionSelect
              aria-label={t`Next stage`}
              value={branch.next}
              options={
                nextOptions.some((option) => option.value === branch.next)
                  ? nextOptions
                  : [{ value: branch.next, label: branch.next }, ...nextOptions]
              }
              onValueChange={(next) => onUpdateBranch(branch.id, { next })}
              disabled={disabled}
            />
            <Button
              variant="text"
              className="font-normal"
              disabled={disabled}
              onClick={() => onRemoveBranch(branch.id)}
            >
              <Trans>Remove branch</Trans>
            </Button>
          </div>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="text" className="font-normal" onClick={onAddChild} disabled={disabled}>
          <Trans>Add stage</Trans>
        </Button>
        <Button variant="text" className="font-normal" onClick={onAddBranch} disabled={disabled}>
          <Trans>Add branch</Trans>
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Move stage up`}
          onClick={() => onMove(-1)}
          disabled={disabled || node.id === definition.start}
        >
          <ArrowUp />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Move stage down`}
          onClick={() => onMove(1)}
          disabled={disabled || node.id === definition.start}
        >
          <ArrowDown />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Remove stage`}
          className="text-destructive"
          onClick={onRemove}
          disabled={disabled || node.id === definition.start}
        >
          <Trash2 />
        </Button>
      </div>
    </article>
  );
}

export function SopEditor({
  draft,
  members,
  pending,
  error,
  onArchive,
  onSave,
  onCancel,
}: {
  draft: SopDraft;
  members: readonly Bot[];
  pending: boolean;
  error: string | null;
  onArchive?: () => void;
  onSave: (draft: SopDraft) => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const nameId = useId();
  const descriptionId = useId();
  const [name, setName] = useState(draft.name);
  const [description, setDescription] = useState(draft.description);
  const [definition, setDefinition] = useState(draft.definition);
  const [problem, setProblem] = useState<string | null>(null);
  const rows = layoutSopTree(definition);
  const issues = sopEditorIssues(definition, members);
  const invalid = issues.length > 0 || !name.trim();
  const defaultOwner = members[0]?.id ?? SOP_HUMAN_OWNER;
  return (
    <div className="space-y-4" data-testid="sop-editor">
      <div>
        <h3 className="text-body font-medium text-foreground">
          {draft.sopId ? <Trans>Edit flow</Trans> : <Trans>New flow</Trans>}
        </h3>
        <p className="mt-1 text-body-sm text-muted-foreground">
          <Trans>Each stage hands work to one owner, and only the branches you declare.</Trans>
        </p>
      </div>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor={nameId}>
            <Trans>Name</Trans>
          </FieldLabel>
          <Input
            id={nameId}
            value={name}
            maxLength={SOP_NAME_MAX}
            onChange={(event) => setName(event.target.value)}
            disabled={pending}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={descriptionId}>
            <Trans>Description</Trans>
          </FieldLabel>
          <Textarea
            id={descriptionId}
            value={description}
            rows={2}
            onChange={(event) => setDescription(event.target.value)}
            disabled={pending}
          />
        </Field>
      </FieldGroup>
      {issues.length > 0 ? (
        <ul role="alert" className="space-y-1 text-body-sm text-destructive">
          {issues.map((issue) => (
            <li key={issue}>{issue}</li>
          ))}
        </ul>
      ) : null}
      {problem ? (
        <p role="alert" className="text-body-sm text-destructive">
          {problem}
        </p>
      ) : null}
      <div className="space-y-3">
        {rows.map(({ node, depth }, index) => (
          <div key={node.id} style={{ paddingLeft: Math.min(depth, 6) * 16 }}>
            <StageCard
              node={node}
              index={index}
              definition={definition}
              members={members}
              disabled={pending}
              onChange={(patch) =>
                setDefinition((current) => updateSopNode(current, node.id, patch))
              }
              onUpdateBranch={(branchId, patch) =>
                setDefinition((current) => updateSopBranch(current, node.id, branchId, patch))
              }
              onRemove={() => {
                const result = removeSopNode(definition, node.id);
                if ("error" in result) setProblem(result.error);
                else {
                  setProblem(null);
                  setDefinition(result.definition);
                }
              }}
              onMove={(direction) =>
                setDefinition((current) => moveSopNode(current, node.id, direction))
              }
              onAddChild={() => {
                const result = addSopChild(definition, node.id, defaultOwner);
                setProblem(null);
                setDefinition(result.definition);
              }}
              onAddBranch={() => {
                const result = addSopBranch(definition, node.id);
                if ("error" in result) setProblem(result.error);
                else {
                  setProblem(null);
                  setDefinition(result.definition);
                }
              }}
              onRemoveBranch={(branchId) =>
                setDefinition((current) => removeSopBranch(current, node.id, branchId))
              }
            />
          </div>
        ))}
      </div>
      {error ? (
        <p role="alert" className="text-body-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button
          className="flex-1"
          disabled={pending || invalid}
          onClick={() =>
            onSave({
              ...draft,
              name: name.trim(),
              description: description.trim(),
              definition,
            })
          }
        >
          {pending ? <Trans>Saving…</Trans> : <Trans>Save flow</Trans>}
        </Button>
        <Button variant="text" className="font-normal" onClick={onCancel} disabled={pending}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
      {invalid ? (
        <p className="text-body-sm text-muted-foreground">
          <Trans>Fill every stage's instruction and completion standard to save.</Trans>
        </p>
      ) : null}
      {onArchive ? (
        <Button
          variant="text"
          className="font-normal text-destructive"
          onClick={onArchive}
          disabled={pending}
        >
          <Trans>Archive flow</Trans>
        </Button>
      ) : null}
    </div>
  );
}
