// @vitest-environment jsdom

import type { Sop, SopDefinition, SopRun } from "@rakazo/contracts";
import { notifyManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import GroupFlowsScreen from "../../app/group-flows";
import { queryClient } from "../query/query";

const { rpc, alert, announce } = vi.hoisted(() => ({
  rpc: vi.fn(),
  alert: vi.fn(),
  announce: vi.fn(),
}));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: (parts: TemplateStringsArray) => parts.join("") }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../api/api", () => ({
  rpc,
  currentApiBase: () => "http://api.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async (spaceId: string | null = "space-1") => ({
    apiBase: "http://api.test",
    sessionGeneration: 1,
    headers: spaceId ? { "x-rakazo-space-id": spaceId } : {},
  }),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../native/native", () => ({
  native: { fill: "#eee" },
  useMobileTokens: () => ({
    background: "#fff",
    foreground: "#000",
    mutedForeground: "#666",
    border: "#ddd",
    destructive: "#b00",
  }),
}));
vi.mock("../native/announce", () => ({ announceToScreenReader: announce }));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useLocalSearchParams: () => ({ groupId: "group-1" }),
  useRouter: () => ({ back: vi.fn() }),
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Alert: { alert },
    ScrollView: View,
    View,
    Text: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
    TextInput: ({
      value,
      onChangeText,
      multiline,
      accessibilityLabel,
    }: {
      value: string;
      onChangeText: (value: string) => void;
      multiline?: boolean;
      accessibilityLabel?: string;
    }) =>
      multiline ? (
        <textarea
          aria-label={accessibilityLabel}
          value={value}
          onChange={(event) => onChangeText(event.target.value)}
        />
      ) : (
        <input
          aria-label={accessibilityLabel}
          value={value}
          onChange={(event) => onChangeText(event.target.value)}
        />
      ),
  };
});
vi.mock("../../components/native/glass-title", () => ({ glassHeaderOptions: () => ({}) }));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" onClick={onPress} disabled={disabled}>
      {label}
    </button>
  ),
}));
notifyManager.setScheduler((callback) => callback());

const definition: SopDefinition = {
  start: "intake",
  nodes: [
    {
      id: "intake",
      name: "Intake",
      ownerBotId: "bot-1",
      instruction: "Read it",
      doneWhen: "Classified",
      artifacts: [],
      branches: [{ id: "ready", when: "Ready", next: "review" }],
    },
    {
      id: "review",
      name: "Review",
      ownerBotId: "human",
      instruction: "Approve it",
      doneWhen: "Approved",
      artifacts: [],
      branches: [{ id: "approve", when: "Approved", next: "publish" }],
    },
    {
      id: "publish",
      name: "Publish",
      ownerBotId: "bot-2",
      instruction: "Post it",
      doneWhen: "Posted",
      artifacts: [],
      branches: [],
    },
  ],
};

const sop: Sop = {
  id: "sop-1",
  spaceId: "space-1",
  groupId: "group-1",
  name: "Support triage",
  description: "Route and answer.",
  definition,
  version: 1,
  status: "published",
  createdByUserId: "user-1",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function run(status: SopRun["steps"][number]["status"], currentStepId = "review"): SopRun {
  return {
    id: "run-1",
    sopId: "sop-1",
    spaceId: "space-1",
    groupId: "group-1",
    threadId: "thread-1",
    userId: "user-1",
    status: "waiting_human",
    currentStepId,
    definition,
    path: [currentStepId],
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    steps: [
      {
        id: "step-1",
        sopRunId: "run-1",
        stepId: currentStepId,
        branchId: null,
        botId: currentStepId === "intake" ? "bot-1" : null,
        runId: null,
        status,
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: null,
      },
    ],
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
  rpc.mockImplementation(async (procedure: string) => {
    if (procedure === "sops/list") return [sop];
    if (procedure === "sops/listRuns") return [run("waiting_human")];
    return undefined;
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
});

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((item) => item.textContent === label);

async function render() {
  await act(async () => root.render(<GroupFlowsScreen />));
  await vi.waitFor(() => expect(container.textContent).toContain("Support triage"));
}

it("lists flows and starts one with the request", async () => {
  await render();
  expect(container.textContent).toContain("Support triage");
  await act(async () => button("Start")!.click());
  const message = container.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      message,
      "Where is my refund?",
    );
    message.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(button("Start flow")!.disabled).toBe(false);
  await act(async () => button("Start flow")!.click());
  await vi.waitFor(() =>
    expect(rpc).toHaveBeenCalledWith(
      "sops/start",
      {
        sopId: "sop-1",
        groupId: "group-1",
        message: "Where is my refund?",
      },
      expect.anything(),
    ),
  );
});

it("approves a human gate with the chosen branch", async () => {
  await render();
  expect(container.textContent).toContain("Approve it");
  expect(container.textContent).toContain("Done when: Approved");
  await act(async () => button("Approve")!.click());
  const choices = alert.mock.calls[0]![2] as Array<{ text: string; onPress: () => void }>;
  await act(async () => choices[0]!.onPress());
  await vi.waitFor(() =>
    expect(rpc).toHaveBeenCalledWith(
      "sops/approve",
      {
        sopRunId: "run-1",
        branchId: "approve",
      },
      expect.anything(),
    ),
  );
});

it("returns the gate with a reason", async () => {
  await render();
  const reason = container.querySelector<HTMLInputElement>('[aria-label="Reason when returning"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      reason,
      "Wrong category",
    );
    reason.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Return")!.click());
  await vi.waitFor(() =>
    expect(rpc).toHaveBeenCalledWith(
      "sops/reject",
      {
        sopRunId: "run-1",
        reason: "Wrong category",
      },
      expect.anything(),
    ),
  );
});

it("retries a stage that needs review", async () => {
  rpc.mockImplementation(async (procedure: string) => {
    if (procedure === "sops/list") return [sop];
    if (procedure === "sops/listRuns") return [run("needs_review", "intake")];
    return undefined;
  });
  await render();
  await act(async () => button("Run this stage again")!.click());
  await vi.waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("sops/retry", { sopRunId: "run-1" }, expect.anything()),
  );
});

it("accepts a stage that needs review with the chosen branch", async () => {
  rpc.mockImplementation(async (procedure: string) => {
    if (procedure === "sops/list") return [sop];
    if (procedure === "sops/listRuns") return [run("needs_review", "intake")];
    return undefined;
  });
  await render();
  await act(async () => button("Accept")!.click());
  const choices = alert.mock.calls[0]![2] as Array<{ text: string; onPress: () => void }>;
  await act(async () => choices[0]!.onPress());
  await vi.waitFor(() =>
    expect(rpc).toHaveBeenCalledWith(
      "sops/accept",
      { sopRunId: "run-1", branchId: "ready" },
      expect.anything(),
    ),
  );
});
