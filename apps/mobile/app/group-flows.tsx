import { Trans, useLingui } from "@lingui/react/macro";
import type { Sop, SopRun, SopRunStatus } from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, ScrollView, Text, TextInput, View } from "react-native";
import { glassHeaderOptions } from "../components/native/glass-title";
import { NativeActionButton } from "../components/native/native-action-button";
import { selectedSpaceId } from "../lib/api/api";
import { errorText } from "../lib/api/user-error";
import { useSideInsets } from "../lib/layout/side-insets";
import { announceToScreenReader } from "../lib/native/announce";
import { native, useMobileTokens } from "../lib/native/native";
import { queryClient, rpcQuery, useSave } from "../lib/query/query";
import type { SettingsTarget } from "../lib/query/settings-target";

function RunStatus({ status, color }: { status: SopRunStatus; color: string }) {
  const style = { color, fontSize: 14 };
  switch (status) {
    case "running":
      return (
        <Text accessibilityLiveRegion="polite" style={style}>
          <Trans>Running</Trans>
        </Text>
      );
    case "waiting_human":
      return (
        <Text accessibilityLiveRegion="polite" style={style}>
          <Trans>Needs you</Trans>
        </Text>
      );
    case "completed":
      return (
        <Text accessibilityLiveRegion="polite" style={style}>
          <Trans>Completed</Trans>
        </Text>
      );
    case "cancelled":
      return (
        <Text accessibilityLiveRegion="polite" style={style}>
          <Trans>Cancelled</Trans>
        </Text>
      );
    case "failed":
      return (
        <Text accessibilityLiveRegion="polite" style={style}>
          <Trans>Failed</Trans>
        </Text>
      );
  }
}

function nodeName(run: SopRun, stepId: string | null): string {
  if (!stepId) return "";
  return run.definition.nodes.find((node) => node.id === stepId)?.name ?? stepId;
}

export default function GroupFlowsScreen() {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const sideInsets = useSideInsets();
  const router = useRouter();
  const { groupId } = useLocalSearchParams<{ groupId: string }>();
  const [spaceId] = useState(() => selectedSpaceId() ?? undefined);
  const target: SettingsTarget | undefined = spaceId ? { scope: "space", spaceId } : undefined;
  const sopsRead = rpcQuery("sops/list", { groupId }, spaceId);
  const runsRead = rpcQuery("sops/listRuns", { groupId }, spaceId);
  const sopsQuery = useQuery(sopsRead, queryClient);
  const runsQuery = useQuery(runsRead, queryClient);
  const [startingSopId, setStartingSopId] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [reasons, setReasons] = useState<Record<string, string>>({});

  const saving = useSave({
    target,
    save: async (
      input:
        | { action: "start"; sopId: string; groupId: string; message: string }
        | { action: "approve"; sopRunId: string; branchId?: string }
        | { action: "accept"; sopRunId: string; branchId?: string }
        | { action: "reject"; sopRunId: string; reason: string }
        | { action: "retry"; sopRunId: string }
        | { action: "cancel"; sopRunId: string },
      send,
    ) => {
      switch (input.action) {
        case "start":
          await send("sops/start", {
            sopId: input.sopId,
            groupId: input.groupId,
            message: input.message,
          });
          return;
        case "approve":
          await send("sops/approve", {
            sopRunId: input.sopRunId,
            ...(input.branchId ? { branchId: input.branchId } : {}),
          });
          return;
        case "accept":
          await send("sops/accept", {
            sopRunId: input.sopRunId,
            ...(input.branchId ? { branchId: input.branchId } : {}),
          });
          return;
        case "reject":
          await send("sops/reject", { sopRunId: input.sopRunId, reason: input.reason });
          return;
        case "retry":
          await send("sops/retry", { sopRunId: input.sopRunId });
          return;
        case "cancel":
          await send("sops/cancel", { sopRunId: input.sopRunId });
      }
    },
    stale: [sopsRead.queryKey, runsRead.queryKey],
    onSaved: () => {
      setMessage("");
      setReasons({});
      setStartingSopId(null);
    },
    onFailed: (failure) =>
      announceToScreenReader(errorText(failure, t`Could not update this flow.`)),
  });
  const pending = saving.pending;
  const error = saving.error ? errorText(saving.error, t`Could not update this flow.`) : null;

  useEffect(() => {
    if (error) announceToScreenReader(error);
  }, [error]);

  const sops = sopsQuery.data ?? [];
  const runs = (runsQuery.data ?? []).filter(
    (run) => run.status === "running" || run.status === "waiting_human",
  );

  function chooseBranch(run: SopRun, action: "approve" | "accept") {
    const node = run.definition.nodes.find((candidate) => candidate.id === run.currentStepId);
    if (!node) return;
    if (node.branches.length === 0) {
      saving.run({ action, sopRunId: run.id });
      return;
    }
    Alert.alert(t`Choose outcome`, undefined, [
      ...node.branches.map((branch) => ({
        text: branch.when,
        onPress: () => saving.run({ action, sopRunId: run.id, branchId: branch.id }),
      })),
      { text: t`Cancel`, style: "cancel" as const },
    ]);
  }

  function confirmCancel(run: SopRun) {
    Alert.alert(t`Cancel this flow?`, t`Its running stage stops.`, [
      { text: t`Keep running`, style: "cancel" },
      {
        text: t`Cancel flow`,
        style: "destructive",
        onPress: () => saving.run({ action: "cancel", sopRunId: run.id }),
      },
    ]);
  }

  return (
    <>
      <Stack.Screen options={glassHeaderOptions(t`Flows`)} />
      <ScrollView
        style={[{ flex: 1, backgroundColor: tokens.background }, sideInsets]}
        contentContainerStyle={{ padding: 24, gap: 16 }}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
      >
        <Text style={{ color: tokens.mutedForeground, fontSize: 14 }}>
          {t`Standard steps this group runs, with a person at every approval gate.`}
        </Text>
        {sopsQuery.isPending ? (
          <Text style={{ color: tokens.mutedForeground }}>{t`Loading…`}</Text>
        ) : sopsQuery.error ? (
          <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
            {errorText(sopsQuery.error, t`Could not load flows.`)}
          </Text>
        ) : sops.length === 0 ? (
          <Text style={{ color: tokens.mutedForeground }}>
            {t`No flows yet. Create one on the web to give this group a standard way to work.`}
          </Text>
        ) : (
          sops.map((sop: Sop) => (
            <View
              key={sop.id}
              style={{
                borderWidth: 1,
                borderColor: tokens.border,
                borderRadius: 16,
                padding: 16,
                gap: 8,
              }}
            >
              <Text style={{ color: tokens.foreground, fontSize: 16, fontWeight: "600" }}>
                {sop.name}
              </Text>
              {sop.description ? (
                <Text style={{ color: tokens.mutedForeground }}>{sop.description}</Text>
              ) : null}
              <NativeActionButton
                label={startingSopId === sop.id ? t`Close` : t`Start`}
                variant="text"
                onPress={() => {
                  setStartingSopId((current) => (current === sop.id ? null : sop.id));
                  setMessage("");
                }}
                disabled={pending}
              />
              {startingSopId === sop.id ? (
                <View style={{ gap: 8 }}>
                  <TextInput
                    accessibilityLabel={t`What needs doing`}
                    value={message}
                    onChangeText={setMessage}
                    multiline
                    placeholder={t`Describe the request this flow should handle.`}
                    placeholderTextColor={tokens.mutedForeground}
                    style={{
                      backgroundColor: native.fill,
                      borderRadius: 11,
                      padding: 12,
                      minHeight: 88,
                      color: tokens.foreground,
                      fontSize: 16,
                    }}
                  />
                  <NativeActionButton
                    label={pending ? t`Starting…` : t`Start flow`}
                    onPress={() =>
                      saving.run({
                        action: "start",
                        sopId: sop.id,
                        groupId,
                        message: message.trim(),
                      })
                    }
                    disabled={pending || !message.trim()}
                  />
                </View>
              ) : null}
            </View>
          ))
        )}
        {runs.length > 0 ? (
          <Text style={{ color: tokens.mutedForeground, fontSize: 14, fontWeight: "600" }}>
            {t`Active flows`}
          </Text>
        ) : null}
        {runs.map((run) => {
          const node = run.definition.nodes.find((candidate) => candidate.id === run.currentStepId);
          const step = run.steps.find((candidate) => candidate.stepId === run.currentStepId);
          const humanGate = step?.status === "waiting_human";
          const needsReview = step?.status === "needs_review";
          const timedOut = step?.status === "timed_out";
          return (
            <View
              key={run.id}
              style={{
                borderWidth: 1,
                borderColor: tokens.border,
                borderRadius: 16,
                padding: 16,
                gap: 8,
              }}
            >
              <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                <Text style={{ color: tokens.foreground, fontSize: 16, fontWeight: "600" }}>
                  {node?.name ?? run.currentStepId}
                </Text>
                <RunStatus status={run.status} color={tokens.mutedForeground} />
              </View>
              <Text style={{ color: tokens.mutedForeground, fontSize: 14 }}>
                {run.path.map((stepId) => nodeName(run, stepId)).join(" → ")}
              </Text>
              {humanGate || needsReview || timedOut ? (
                <View style={{ gap: 2 }}>
                  <Text style={{ color: tokens.foreground, fontSize: 14 }}>
                    {node?.instruction}
                  </Text>
                  <Text style={{ color: tokens.mutedForeground, fontSize: 14 }}>
                    <Trans>Done when: {node?.doneWhen}</Trans>
                  </Text>
                </View>
              ) : null}
              {humanGate ? (
                <View style={{ gap: 8 }}>
                  <NativeActionButton
                    label={t`Approve`}
                    onPress={() => chooseBranch(run, "approve")}
                    disabled={pending}
                  />
                  <TextInput
                    accessibilityLabel={t`Reason when returning`}
                    value={reasons[run.id] ?? ""}
                    onChangeText={(value) =>
                      setReasons((current) => ({ ...current, [run.id]: value }))
                    }
                    placeholder={t`Reason when returning`}
                    placeholderTextColor={tokens.mutedForeground}
                    style={{
                      backgroundColor: native.fill,
                      borderRadius: 11,
                      padding: 12,
                      color: tokens.foreground,
                      fontSize: 16,
                    }}
                  />
                  <NativeActionButton
                    label={t`Return`}
                    prominence="destructive"
                    onPress={() =>
                      saving.run({
                        action: "reject",
                        sopRunId: run.id,
                        reason: (reasons[run.id] ?? "").trim(),
                      })
                    }
                    disabled={pending || !(reasons[run.id] ?? "").trim()}
                  />
                </View>
              ) : null}
              {needsReview ? (
                <View style={{ gap: 8 }}>
                  <NativeActionButton
                    label={t`Accept`}
                    onPress={() => chooseBranch(run, "accept")}
                    disabled={pending}
                  />
                  <NativeActionButton
                    label={t`Run this stage again`}
                    onPress={() => saving.run({ action: "retry", sopRunId: run.id })}
                    disabled={pending}
                  />
                </View>
              ) : null}
              {timedOut ? (
                <NativeActionButton
                  label={t`Run this stage again`}
                  onPress={() => saving.run({ action: "retry", sopRunId: run.id })}
                  disabled={pending}
                />
              ) : null}
              <NativeActionButton
                label={t`Cancel flow`}
                variant="text"
                prominence="destructive"
                onPress={() => confirmCancel(run)}
                disabled={pending}
              />
            </View>
          );
        })}
        {error ? (
          <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
            {error}
          </Text>
        ) : null}
        <NativeActionButton
          label={t`Back to group settings`}
          variant="text"
          onPress={() => router.back()}
        />
      </ScrollView>
    </>
  );
}
