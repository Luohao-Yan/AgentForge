// @vitest-environment jsdom

import type { Bot, SopDefinition, SopRun } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const rpcMock = vi.hoisted(() => ({
  sops: {
    list: vi.fn(),
    listRuns: vi.fn(),
    approve: vi.fn(),
    accept: vi.fn(),
    reject: vi.fn(),
    retry: vi.fn(),
    cancel: vi.fn(),
  },
}));
vi.mock("../../../lib/query/rpc", () => ({
  rpc: rpcMock,
  rpcForSpace: () => rpcMock,
  createSpaceRpc: () => rpcMock,
  selectedSpaceId: () => "space-1",
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: (parts: TemplateStringsArray) => parts.join("") }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

import { rpc } from "../../../lib/query/rpc";
import { SopRunCard } from "./SopRunCard";
import { testBot } from "./sop-test-support";

const members: Bot[] = [testBot("bot-1", "Researcher"), testBot("bot-2", "Writer")];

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

function step(
  id: string,
  stepId: string,
  status: SopRun["steps"][number]["status"],
): SopRun["steps"][number] {
  return {
    id,
    sopRunId: "run-1",
    stepId,
    branchId: null,
    botId: null,
    runId: null,
    status,
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: status === "completed" ? "2026-01-01T00:01:00.000Z" : null,
  };
}

function humanGateRun(): SopRun {
  return {
    id: "run-1",
    sopId: "sop-1",
    spaceId: "space-1",
    groupId: "group-1",
    threadId: "thread-1",
    userId: "user-1",
    status: "waiting_human",
    currentStepId: "review",
    definition,
    path: ["intake", "review"],
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    steps: [step("step-1", "intake", "completed"), step("step-2", "review", "waiting_human")],
  };
}

function reviewRun(): SopRun {
  return {
    ...humanGateRun(),
    currentStepId: "intake",
    path: ["intake"],
    steps: [step("step-1", "intake", "needs_review")],
  };
}

let queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
let container: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  queryClient.clear();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const fn of Object.values(rpcMock.sops)) fn.mockReset();
  vi.unstubAllGlobals();
});

async function mount(run: SopRun) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <QueryClientProvider client={queryClient}>
        <SopRunCard run={run} members={members} />
      </QueryClientProvider>,
    ),
  );
  return container;
}

describe("SopRunCard", () => {
  it("shows the approval gate and records the chosen branch", async () => {
    rpcMock.sops.approve.mockResolvedValue(undefined);
    const host = await mount(humanGateRun());
    expect(host.textContent).toContain("Review");
    expect(host.textContent).toContain("Human approval");
    expect(host.textContent).toContain("Intake → Review");
    expect(host.textContent).toContain("Approve it");
    expect(host.textContent).toContain("Done when: Approved");
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "Approve")!
        .click(),
    );
    await vi.waitFor(() =>
      expect(rpc.sops.approve).toHaveBeenCalledWith({
        sopRunId: "run-1",
        branchId: "approve",
      }),
    );
  });

  it("returns the gate with a reason", async () => {
    rpcMock.sops.reject.mockResolvedValue(undefined);
    const host = await mount(humanGateRun());
    const reason = host.querySelector<HTMLInputElement>('[aria-label="Reason when returning"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        reason,
        "Wrong category",
      );
      reason.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "Return")!
        .click(),
    );
    await vi.waitFor(() =>
      expect(rpc.sops.reject).toHaveBeenCalledWith({
        sopRunId: "run-1",
        reason: "Wrong category",
      }),
    );
  });

  it("retries a stage that needs review", async () => {
    rpcMock.sops.retry.mockResolvedValue(undefined);
    const host = await mount(reviewRun());
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "Run this stage again")!
        .click(),
    );
    await vi.waitFor(() => expect(rpc.sops.retry).toHaveBeenCalledWith({ sopRunId: "run-1" }));
  });

  it("accepts a stage that needs review with the chosen branch", async () => {
    rpcMock.sops.accept.mockResolvedValue(undefined);
    const host = await mount(reviewRun());
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "Accept")!
        .click(),
    );
    await vi.waitFor(() =>
      expect(rpc.sops.accept).toHaveBeenCalledWith({
        sopRunId: "run-1",
        branchId: "ready",
      }),
    );
  });

  it("cancels a running flow", async () => {
    rpcMock.sops.cancel.mockResolvedValue(undefined);
    const run = { ...humanGateRun(), status: "running" as const, currentStepId: "intake" };
    const host = await mount(run);
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "Cancel flow")!
        .click(),
    );
    await vi.waitFor(() => expect(rpc.sops.cancel).toHaveBeenCalledWith({ sopRunId: "run-1" }));
  });
});
