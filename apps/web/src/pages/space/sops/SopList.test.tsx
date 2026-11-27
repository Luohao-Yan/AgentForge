// @vitest-environment jsdom

import type { Bot, Sop, SopDefinition, SopRun } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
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
    create: vi.fn(),
    update: vi.fn(),
    start: vi.fn(),
    archive: vi.fn(),
    approve: vi.fn(),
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
import { SopList } from "./SopList";
import { testBot } from "./sop-test-support";

const definition: SopDefinition = {
  start: "intake",
  nodes: [
    {
      id: "intake",
      name: "Intake",
      ownerBotId: "bot-1",
      instruction: "Read the request.",
      doneWhen: "Classified.",
      artifacts: [],
      branches: [{ id: "ready", when: "Ready", next: "publish" }],
    },
    {
      id: "publish",
      name: "Publish",
      ownerBotId: "bot-2",
      instruction: "Publish the answer.",
      doneWhen: "Posted.",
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
  description: "Route a request and answer it.",
  definition,
  version: 1,
  status: "published",
  createdByUserId: "user-1",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const run: SopRun = {
  id: "run-1",
  sopId: "sop-1",
  spaceId: "space-1",
  groupId: "group-1",
  threadId: "thread-1",
  userId: "user-1",
  status: "waiting_human",
  currentStepId: "intake",
  definition,
  path: ["intake"],
  startedAt: "2026-01-01T00:00:00.000Z",
  completedAt: null,
  steps: [
    {
      id: "step-1",
      sopRunId: "run-1",
      stepId: "intake",
      branchId: null,
      botId: "bot-1",
      runId: "stage-run-1",
      status: "needs_review",
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:01:00.000Z",
    },
  ],
};

const members: Bot[] = [testBot("bot-1", "Researcher"), testBot("bot-2", "Writer")];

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

async function mount(rows: Sop[] = [sop]) {
  rpcMock.sops.list.mockResolvedValue(rows);
  rpcMock.sops.listRuns.mockResolvedValue([run]);
  rpcMock.sops.create.mockResolvedValue(sop);
  rpcMock.sops.update.mockResolvedValue(sop);
  rpcMock.sops.start.mockResolvedValue(run);
  rpcMock.sops.archive.mockResolvedValue({ ok: true });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <QueryClientProvider client={queryClient}>
        <SopList groupId="group-1" members={members} />
      </QueryClientProvider>,
    ),
  );
  await act(flush);
  return container;
}

function button(host: HTMLElement, label: string) {
  return [...host.querySelectorAll("button")].find((candidate) => candidate.textContent === label)!;
}

describe("SopList", () => {
  it("lists flows and their active runs", async () => {
    const host = await mount();
    expect(host.textContent).toContain("Support triage");
    expect(host.textContent).toContain("Route a request and answer it.");
    expect(host.textContent).toContain("Published");
    expect(host.textContent).toContain("Intake");
  });

  it("reveals archived definitions without offering to run them", async () => {
    const host = await mount([{ ...sop, status: "archived" }]);
    expect(host.textContent).toContain("Archived");
    expect(button(host, "Edit")).toBeUndefined();
    expect(button(host, "Start")).toBeUndefined();
    await act(async () => button(host, "Show archived").click());
    await vi.waitFor(() =>
      expect(
        rpcMock.sops.list.mock.calls.some(
          ([input]) => (input as { includeArchived?: boolean }).includeArchived === true,
        ),
      ).toBe(true),
    );
  });

  it("opens the editor for a new flow and cancels it", async () => {
    const host = await mount();
    await act(async () => button(host, "New flow").click());
    expect(host.querySelector('[data-testid="sop-editor"]')).not.toBeNull();
    await act(async () => button(host, "Cancel").click());
    expect(host.querySelector('[data-testid="sop-editor"]')).toBeNull();
    expect(host.textContent).toContain("Support triage");
  });

  it("starts a flow with the request", async () => {
    const host = await mount();
    await act(async () => button(host, "Start").click());
    const message = host.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        message,
        "Where is my refund?",
      );
      message.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(host, "Start flow").click());
    await vi.waitFor(() =>
      expect(rpc.sops.start).toHaveBeenCalledWith({
        sopId: "sop-1",
        groupId: "group-1",
        message: "Where is my refund?",
      }),
    );
  });

  it("opens an existing flow in the editor", async () => {
    const host = await mount();
    await act(async () => button(host, "Edit").click());
    expect(host.querySelector('[data-testid="sop-editor"]')).not.toBeNull();
    expect(host.querySelector<HTMLInputElement>('[data-testid="sop-editor"] input')?.value).toBe(
      "Support triage",
    );
  });

  it("archives a flow", async () => {
    const host = await mount();
    await act(async () => button(host, "Edit").click());
    await act(async () => button(host, "Archive flow").click());
    await vi.waitFor(() => expect(rpc.sops.archive).toHaveBeenCalledWith({ sopId: "sop-1" }));
  });
});
