import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot, Group, GroupRoutingMode, GroupRoutingPolicy } from "@rakazo/contracts";
import {
  GROUP_MEMBER_MAX,
  GROUP_MEMBER_MIN,
  GROUP_MEMBER_ROLE_MAX_LENGTH,
  GROUP_NAME_MAX_LENGTH,
  GROUP_ROUTING_MAX_GUIDANCE_LENGTH,
  GROUP_ROUTING_MAX_HISTORY,
  GROUP_ROUTING_MAX_RESPONDERS,
  GROUP_ROUTING_MAX_TIMEOUT_MS,
  GROUP_ROUTING_MIN_TIMEOUT_MS,
} from "@rakazo/contracts";
import {
  BotAvatar,
  Button,
  Checkbox,
  Field,
  FieldGroup,
  FieldLabel,
  GroupAvatar,
  Input,
  OptionSelect,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "@rakazo/ui-web";
import { X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { errorText } from "../../lib/query/user-error";
import { useEventListener } from "../../lib/use-event-listener";
import { DeleteItemDialog } from "../shell/create-delete-dialogs";
import { GroupFilesList } from "./GroupFilesList";
import { SpaceMemorySection } from "./KnowledgeSection";
import { SopList } from "./sops/SopList";

function validSelection(name: string, selected: readonly string[]) {
  return (
    Boolean(name.trim()) &&
    selected.length >= GROUP_MEMBER_MIN &&
    selected.length <= GROUP_MEMBER_MAX
  );
}

function sameMembers(left: readonly string[], right: readonly string[]) {
  if (left.length !== right.length) return false;
  const rightIds = new Set(right);
  return left.every((id) => rightIds.has(id));
}

function MemberPicker({
  bots,
  selected,
  onChange,
  roles,
  onRoleChange,
  onOpenBot,
  initiallyExpanded = false,
}: {
  bots: Bot[];
  selected: string[];
  onChange: (selected: string[]) => void;
  roles: Record<string, string>;
  onRoleChange: (botId: string, role: string) => void;
  onOpenBot?: (botId: string) => void;
  initiallyExpanded?: boolean;
}) {
  const { t } = useLingui();
  const listId = useId();
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [query, setQuery] = useState("");
  // Every bot ever selected this session, picked here or arriving with a
  // refreshed group, stays listed when collapsed, so an unchecked member
  // remains re-checkable until the form is saved.
  const [everPicked, setEverPicked] = useState<ReadonlySet<string>>(() => new Set(selected));
  if (selected.some((id) => !everPicked.has(id))) {
    setEverPicked(new Set([...everPicked, ...selected]));
  }
  const selectable = useMemo(() => bots.filter((bot) => !bot.archivedAt), [bots]);
  // The filter field only exists in the expanded view; never let a stale
  // query hide members when the list is collapsed.
  const needle = expanded ? query.trim().toLowerCase() : "";
  const visible = useMemo(() => {
    const base = expanded ? selectable : selectable.filter((bot) => everPicked.has(bot.id));
    if (!needle) return base;
    return base.filter((bot) => bot.name.toLowerCase().includes(needle));
  }, [expanded, selectable, everPicked, needle]);

  function toggle(botId: string) {
    if (selected.includes(botId)) {
      onChange(selected.filter((id) => id !== botId));
    } else if (selected.length < GROUP_MEMBER_MAX) {
      onChange([...selected, botId]);
    }
  }

  return (
    <div className="mt-5 flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between">
        <span className="text-body text-muted-foreground">
          <Trans>Members ({selected.length})</Trans>
        </span>
        <Button
          variant="text"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded((value) => !value)}
          className="font-normal"
        >
          {expanded ? <Trans>Show selected</Trans> : <Trans>Show all</Trans>}
        </Button>
      </div>
      {expanded ? (
        <>
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t`Filter bots`}
            aria-label={t`Filter bots`}
            className="mt-2"
          />
          <p className="mt-2 text-body text-muted-foreground">
            <Trans>
              Pick {GROUP_MEMBER_MIN}–{GROUP_MEMBER_MAX}
            </Trans>
          </p>
        </>
      ) : null}
      <div id={listId} className="mt-2 min-h-0 flex-1 space-y-1 overflow-y-auto">
        {visible.map((bot) => {
          const checked = selected.includes(bot.id);
          return (
            <div key={bot.id} className={`rounded-xl ${checked ? "bg-accent" : "hover:bg-accent"}`}>
              <div className="flex w-full items-center px-2.5 py-2.5">
                <button
                  type="button"
                  onClick={() => onOpenBot?.(bot.id)}
                  className="flex min-w-0 flex-1 items-center gap-3 text-start"
                >
                  <BotAvatar
                    avatarSet={bot.avatarSet}
                    color={bot.color}
                    identity={bot.id}
                    size={32}
                    status={bot.status}
                  />
                  <span className="flex-1 text-body-lg text-foreground" dir="auto">
                    {bot.name}
                  </span>
                </button>
                <Checkbox
                  checked={checked}
                  aria-label={
                    checked ? t`Remove ${bot.name} from the group` : t`Add ${bot.name} to the group`
                  }
                  onCheckedChange={() => toggle(bot.id)}
                />
              </div>
              {checked ? (
                <div className="px-3 pb-3">
                  <Input
                    value={roles[bot.id] ?? ""}
                    onChange={(event) => onRoleChange(bot.id, event.target.value)}
                    placeholder={t`What ${bot.name} handles in this group`}
                    aria-label={t`Role for ${bot.name}`}
                    maxLength={GROUP_MEMBER_ROLE_MAX_LENGTH}
                  />
                </div>
              ) : null}
            </div>
          );
        })}
        {visible.length === 0 ? (
          <p className="px-2.5 py-2.5 text-body text-muted-foreground">
            {expanded ? <Trans>No bots match</Trans> : <Trans>No members yet</Trans>}
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function CreateGroupForm({
  bots,
  onCancel,
  onCreate,
  onOpenBot,
}: {
  bots: Bot[];
  onCancel: () => void;
  onCreate: (input: {
    name: string;
    botIds: string[];
    roles?: Record<string, string>;
    participationMode?: GroupRoutingMode;
    coordinatorBotId?: string | null;
  }) => Promise<void>;
  onOpenBot?: (botId: string) => void;
}) {
  const { t } = useLingui();
  const nameId = useId();
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [roles, setRoles] = useState<Record<string, string>>({});
  const [participationMode, setParticipationMode] = useState<GroupRoutingMode>("smart");
  const [coordinatorBotId, setCoordinatorBotId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selectedBots = selected.flatMap((id) => bots.find((bot) => bot.id === id) ?? []);
  const modeId = useId();
  const coordinatorId = useId();

  async function create() {
    if (
      submitting ||
      !validSelection(name, selected) ||
      (participationMode === "smart" && !coordinatorBotId)
    )
      return;
    setSubmitting(true);
    setError(null);
    try {
      await onCreate({
        name: name.trim(),
        botIds: selected,
        roles,
        participationMode,
        coordinatorBotId: participationMode === "smart" ? coordinatorBotId : null,
      });
    } catch (cause) {
      setError(errorText(cause, t`Could not create group`));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="mb-4 flex items-center justify-between">
        <span className="text-body text-muted-foreground">
          <Trans>New group</Trans>
        </span>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t`Cancel new group`}
          onClick={onCancel}
          className="text-muted-foreground"
        >
          <X className="size-4.5" strokeWidth={1.75} />
        </Button>
      </div>
      {error ? (
        <p role="alert" className="mb-3 text-body text-destructive">
          {error}
        </p>
      ) : null}
      <label htmlFor={nameId} className="block text-body text-muted-foreground">
        <Trans>Name</Trans>
        <Input
          id={nameId}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t`Name this group`}
          maxLength={GROUP_NAME_MAX_LENGTH}
          className="mt-2"
        />
      </label>
      <MemberPicker
        bots={bots}
        selected={selected}
        onChange={(next) => {
          setSelected(next);
          if (
            participationMode === "smart" &&
            (!coordinatorBotId || !next.includes(coordinatorBotId))
          ) {
            setCoordinatorBotId(next[0] ?? null);
          }
        }}
        roles={roles}
        onRoleChange={(botId, role) => setRoles((current) => ({ ...current, [botId]: role }))}
        onOpenBot={onOpenBot}
        initiallyExpanded
      />
      <FieldGroup className="mt-4">
        <Field>
          <FieldLabel htmlFor={modeId}>
            <Trans>Replies</Trans>
          </FieldLabel>
          <OptionSelect
            id={modeId}
            value={participationMode}
            options={[
              { value: "smart", label: t`Smart` },
              { value: "mentions", label: t`Only when mentioned` },
              { value: "everyone", label: t`Everyone` },
            ]}
            onValueChange={(value) => {
              setParticipationMode(value);
              if (value === "smart" && !coordinatorBotId) {
                setCoordinatorBotId(selected[0] ?? null);
              }
            }}
          />
        </Field>
        {participationMode === "smart" ? (
          <Field>
            <FieldLabel htmlFor={coordinatorId}>
              <Trans>Default owner</Trans>
            </FieldLabel>
            <OptionSelect
              id={coordinatorId}
              value={coordinatorBotId}
              options={selectedBots.map((bot) => ({ value: bot.id, label: bot.name }))}
              onValueChange={setCoordinatorBotId}
              required
            />
            <p className="text-body text-muted-foreground">
              <Trans>Answers when no member fits the message.</Trans>
            </p>
          </Field>
        ) : null}
      </FieldGroup>
      <Button
        className="mt-5 w-full"
        disabled={
          submitting ||
          !validSelection(name, selected) ||
          (participationMode === "smart" && !coordinatorBotId)
        }
        onClick={() => void create()}
      >
        {submitting ? <Trans>Creating…</Trans> : <Trans>Create group</Trans>}
      </Button>
    </div>
  );
}

/** The group panel's one view at a time: what it shared, what it remembers, and who is in it. */
export type GroupPanelTab = "files" | "memory" | "flows" | "settings";

/**
 * A group's panel: the team above the files its chat shared, its shared notes and settings. Files
 * open first, so what was made or attached has a home; renaming or changing members is one tap
 * away.
 */
export function GroupPanel({
  group,
  bots,
  onSave,
  onRemove,
  onClose,
  onOpenBot,
  covered = false,
}: {
  group: Group;
  bots: Bot[];
  onSave: (input: {
    name?: string;
    botIds?: string[];
    roles?: Record<string, string>;
    participationMode?: GroupRoutingMode;
    coordinatorBotId?: string | null;
    routingPolicy?: Partial<GroupRoutingPolicy>;
  }) => Promise<void>;
  onRemove: () => Promise<void>;
  onClose: () => void;
  onOpenBot?: (botId: string) => void;
  /** A full-screen overlay is on top, so Escape belongs to it. */
  covered?: boolean;
}) {
  const { t } = useLingui();
  const nameId = useId();
  const [tab, setTab] = useState<GroupPanelTab>("files");
  const [name, setName] = useState(group.name);
  const [selected, setSelected] = useState(group.members.map((member) => member.botId));
  const [roles, setRoles] = useState<Record<string, string>>(() =>
    Object.fromEntries(group.members.map((member) => [member.botId, member.role ?? ""])),
  );
  const [participationMode, setParticipationMode] = useState<GroupRoutingMode>(
    group.participationMode,
  );
  const [coordinatorBotId, setCoordinatorBotId] = useState<string | null>(group.coordinatorBotId);
  const [maxResponders, setMaxResponders] = useState(group.routingPolicy.maxResponders);
  const [historyWindow, setHistoryWindow] = useState(group.routingPolicy.historyWindow);
  const [timeoutSeconds, setTimeoutSeconds] = useState(
    Math.round(group.routingPolicy.timeoutMs / 1000),
  );
  const [fallback, setFallback] = useState<GroupRoutingPolicy["fallback"]>(
    group.routingPolicy.fallback,
  );
  const [guidance, setGuidance] = useState(group.routingPolicy.guidance);
  const modeId = useId();
  const coordinatorId = useId();
  const maxRespondersId = useId();
  const historyWindowId = useId();
  const timeoutId = useId();
  const fallbackId = useId();
  const guidanceId = useId();
  const selectedBots = selected.flatMap((id) => bots.find((bot) => bot.id === id) ?? []);
  // The panel can open on a cached group. A refreshed one replaces whatever was not edited, so a
  // save does not send the cached name or members back as a change.
  const [shownGroup, setShownGroup] = useState(group);
  if (group !== shownGroup) {
    setShownGroup(group);
    if (name === shownGroup.name) setName(group.name);
    const shownMembers = shownGroup.members.map((member) => member.botId);
    if (sameMembers(selected, shownMembers)) {
      setSelected(group.members.map((member) => member.botId));
    }
    setRoles((current) => {
      const next = { ...current };
      for (const member of group.members) {
        if (!(member.botId in next)) next[member.botId] = member.role ?? "";
      }
      return next;
    });
    if (participationMode === shownGroup.participationMode) {
      setParticipationMode(group.participationMode);
    }
    if (coordinatorBotId === shownGroup.coordinatorBotId) {
      setCoordinatorBotId(group.coordinatorBotId);
    }
    if (maxResponders === shownGroup.routingPolicy.maxResponders) {
      setMaxResponders(group.routingPolicy.maxResponders);
    }
    if (historyWindow === shownGroup.routingPolicy.historyWindow) {
      setHistoryWindow(group.routingPolicy.historyWindow);
    }
    if (timeoutSeconds === Math.round(shownGroup.routingPolicy.timeoutMs / 1000)) {
      setTimeoutSeconds(Math.round(group.routingPolicy.timeoutMs / 1000));
    }
    if (fallback === shownGroup.routingPolicy.fallback) {
      setFallback(group.routingPolicy.fallback);
    }
    if (guidance === shownGroup.routingPolicy.guidance) {
      setGuidance(group.routingPolicy.guidance);
    }
  }
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Closing while a save is in flight would let its completion close the panel
  // again after a reopen. While the delete confirmation or an overlay is open,
  // Escape belongs to it.
  useEventListener(saving || confirmingDelete || covered ? null : window, "keydown", (event) => {
    if (
      event.key === "Escape" &&
      !event.defaultPrevented &&
      !event.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      onClose();
    }
  });

  async function save() {
    if (saving) return;
    if (participationMode === "smart" && !coordinatorBotId) {
      setError(t`Choose a default owner before turning on smart replies.`);
      return;
    }
    setSaving(true);
    setError(null);
    const currentRoles = Object.fromEntries(
      group.members.map((member) => [member.botId, member.role ?? ""]),
    );
    const changedRoles = Object.fromEntries(
      Object.entries(roles).filter(
        ([botId, role]) => selected.includes(botId) && currentRoles[botId] !== role,
      ),
    );
    const changedPolicy: Partial<GroupRoutingPolicy> = {};
    if (maxResponders !== group.routingPolicy.maxResponders) {
      changedPolicy.maxResponders = maxResponders;
    }
    if (historyWindow !== group.routingPolicy.historyWindow) {
      changedPolicy.historyWindow = historyWindow;
    }
    if (timeoutSeconds * 1000 !== group.routingPolicy.timeoutMs) {
      changedPolicy.timeoutMs = timeoutSeconds * 1000;
    }
    if (fallback !== group.routingPolicy.fallback) changedPolicy.fallback = fallback;
    if (guidance.trim() !== group.routingPolicy.guidance) {
      changedPolicy.guidance = guidance.trim();
    }
    try {
      await onSave({
        name: name.trim() !== group.name ? name.trim() : undefined,
        botIds: sameMembers(
          selected,
          group.members.map((member) => member.botId),
        )
          ? undefined
          : selected,
        roles: Object.keys(changedRoles).length > 0 ? changedRoles : undefined,
        participationMode:
          participationMode !== group.participationMode ? participationMode : undefined,
        coordinatorBotId:
          coordinatorBotId !== group.coordinatorBotId ? coordinatorBotId : undefined,
        routingPolicy: Object.keys(changedPolicy).length > 0 ? changedPolicy : undefined,
      });
    } catch (cause) {
      setError(errorText(cause, t`Could not save group`));
      return;
    } finally {
      setSaving(false);
    }
    // A save that finishes after the user switched chats must not close
    // whatever panel is open there.
    if (mounted.current) onClose();
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="group-panel">
      <div className="mb-4 flex items-center gap-3">
        <GroupAvatar members={group.members} size={40} />
        <span
          className="min-w-0 flex-1 truncate text-body-lg font-medium text-foreground"
          dir="auto"
        >
          {name}
        </span>
        <Button
          variant="floating"
          size="icon"
          aria-label={t`Close panel`}
          disabled={saving}
          onClick={onClose}
        >
          <X className="size-4.5" strokeWidth={1.75} />
        </Button>
      </div>
      {error ? (
        <p role="alert" className="mb-3 text-body text-destructive">
          {error}
        </p>
      ) : null}
      <Tabs value={tab} onValueChange={(value) => setTab(value as GroupPanelTab)}>
        <TabsList className="mx-auto max-w-full overflow-x-auto">
          <TabsTrigger value="files" data-testid="group-tab-files">
            <Trans>Files</Trans>
          </TabsTrigger>
          <TabsTrigger value="memory" data-testid="group-tab-memory">
            <Trans>Memory</Trans>
          </TabsTrigger>
          <TabsTrigger value="flows" data-testid="group-tab-flows">
            <Trans>Flows</Trans>
          </TabsTrigger>
          <TabsTrigger value="settings" data-testid="group-tab-settings">
            <Trans>Settings</Trans>
          </TabsTrigger>
        </TabsList>
        <TabsContent keepMounted value="files" className="pt-4">
          <GroupFilesList groupId={group.id} bots={bots} />
        </TabsContent>
        <TabsContent keepMounted value="memory" className="pt-4">
          <SpaceMemorySection />
        </TabsContent>
        <TabsContent keepMounted value="flows" className="pt-4">
          <SopList groupId={group.id} members={selectedBots} />
        </TabsContent>
        <TabsContent keepMounted value="settings" className="space-y-4 pt-4">
          <label htmlFor={nameId} className="block text-body text-muted-foreground">
            <Trans>Name</Trans>
            <Input
              id={nameId}
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={GROUP_NAME_MAX_LENGTH}
              className="mt-2"
            />
          </label>
          <MemberPicker
            bots={bots}
            selected={selected}
            onChange={(next) => {
              setSelected(next);
              if (
                participationMode === "smart" &&
                (!coordinatorBotId || !next.includes(coordinatorBotId))
              ) {
                setCoordinatorBotId(next[0] ?? null);
              }
            }}
            roles={roles}
            onRoleChange={(botId, role) => setRoles((current) => ({ ...current, [botId]: role }))}
            onOpenBot={onOpenBot}
          />
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={modeId}>
                <Trans>Replies</Trans>
              </FieldLabel>
              <OptionSelect
                id={modeId}
                value={participationMode}
                options={[
                  { value: "smart", label: t`Smart` },
                  { value: "mentions", label: t`Only when mentioned` },
                  { value: "everyone", label: t`Everyone` },
                ]}
                onValueChange={(value) => {
                  setParticipationMode(value);
                  if (value === "smart" && !coordinatorBotId) {
                    setCoordinatorBotId(selected[0] ?? null);
                  }
                }}
              />
            </Field>
            {participationMode === "smart" ? (
              <Field>
                <FieldLabel htmlFor={coordinatorId}>
                  <Trans>Default owner</Trans>
                </FieldLabel>
                <OptionSelect
                  id={coordinatorId}
                  value={coordinatorBotId}
                  options={selectedBots.map((bot) => ({ value: bot.id, label: bot.name }))}
                  onValueChange={setCoordinatorBotId}
                  required
                />
                <p className="text-body text-muted-foreground">
                  <Trans>Answers when no member fits the message.</Trans>
                </p>
              </Field>
            ) : null}
          </FieldGroup>
          <details className="rounded-xl border border-border p-3">
            <summary className="cursor-pointer text-body text-muted-foreground">
              <Trans>Advanced</Trans>
            </summary>
            <FieldGroup className="mt-3">
              <Field orientation="horizontal">
                <FieldLabel htmlFor={maxRespondersId}>
                  <Trans>Max responders</Trans>
                </FieldLabel>
                <Input
                  id={maxRespondersId}
                  type="number"
                  min={1}
                  max={GROUP_ROUTING_MAX_RESPONDERS}
                  value={maxResponders}
                  onChange={(event) =>
                    setMaxResponders(
                      Math.max(
                        1,
                        Math.min(GROUP_ROUTING_MAX_RESPONDERS, Number(event.target.value) || 1),
                      ),
                    )
                  }
                  className="w-24 text-center"
                />
              </Field>
              <Field orientation="horizontal">
                <FieldLabel htmlFor={historyWindowId}>
                  <Trans>Recent messages</Trans>
                </FieldLabel>
                <Input
                  id={historyWindowId}
                  type="number"
                  min={0}
                  max={GROUP_ROUTING_MAX_HISTORY}
                  value={historyWindow}
                  onChange={(event) =>
                    setHistoryWindow(
                      Math.max(
                        0,
                        Math.min(GROUP_ROUTING_MAX_HISTORY, Number(event.target.value) || 0),
                      ),
                    )
                  }
                  className="w-24 text-center"
                />
              </Field>
              <Field orientation="horizontal">
                <FieldLabel htmlFor={timeoutId}>
                  <Trans>Timeout seconds</Trans>
                </FieldLabel>
                <Input
                  id={timeoutId}
                  type="number"
                  min={GROUP_ROUTING_MIN_TIMEOUT_MS / 1000}
                  max={GROUP_ROUTING_MAX_TIMEOUT_MS / 1000}
                  value={timeoutSeconds}
                  onChange={(event) =>
                    setTimeoutSeconds(
                      Math.max(
                        GROUP_ROUTING_MIN_TIMEOUT_MS / 1000,
                        Math.min(
                          GROUP_ROUTING_MAX_TIMEOUT_MS / 1000,
                          Number(event.target.value) || GROUP_ROUTING_MIN_TIMEOUT_MS / 1000,
                        ),
                      ),
                    )
                  }
                  className="w-24 text-center"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={fallbackId}>
                  <Trans>When nobody fits</Trans>
                </FieldLabel>
                <OptionSelect
                  id={fallbackId}
                  value={fallback}
                  options={[
                    { value: "coordinator", label: t`Ask the default owner` },
                    { value: "silence", label: t`Stay silent` },
                  ]}
                  onValueChange={setFallback}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={guidanceId}>
                  <Trans>Guidance</Trans>
                </FieldLabel>
                <Textarea
                  id={guidanceId}
                  value={guidance}
                  onChange={(event) => setGuidance(event.target.value)}
                  maxLength={GROUP_ROUTING_MAX_GUIDANCE_LENGTH}
                  rows={3}
                  placeholder={t`For example, only the on-call bot answers alerts`}
                />
              </Field>
            </FieldGroup>
          </details>
          <Button
            className="mt-5 w-full"
            disabled={
              saving ||
              !validSelection(name, selected) ||
              (participationMode === "smart" && !coordinatorBotId)
            }
            onClick={() => void save()}
          >
            {saving ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
          </Button>
          <Button
            variant="destructive"
            className="mt-4 w-full"
            disabled={saving}
            onClick={() => setConfirmingDelete(true)}
          >
            <Trans>Delete group</Trans>
          </Button>
        </TabsContent>
      </Tabs>
      {confirmingDelete ? (
        <DeleteItemDialog
          item={group}
          noun="group"
          onCancel={() => setConfirmingDelete(false)}
          onConfirm={onRemove}
        />
      ) : null}
    </div>
  );
}
