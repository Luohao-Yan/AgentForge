import type { AgentRunRequest, AgentRuntime, SecretStore } from "@rakazo/adapter-kit";
import type { Actor, GroupRoutingPolicyOverride } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupRoutingTarget } from "./group-routing.js";
import { createGroupRouting } from "./group-routing.js";

const previousLogger = getLogger();
afterEach(() => installLogger(previousLogger));

function captureLogs() {
  const sink = createTestSink();
  installLogger(createLogger({ service: "rakazo-api", sinks: [sink] }));
  return sink.events;
}

vi.mock("@rakazo/adapters", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rakazo/adapters")>();
  return { ...actual, loadScopeRedactions: vi.fn(async () => ["vault-secret"]) };
});
vi.mock("@rakazo/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rakazo/db")>();
  return {
    ...actual,
    memberHasModelAccess: vi.fn(async () => true),
    recordUsage: vi.fn(async () => undefined),
  };
});

const actor: Actor = {
  userId: "user-1",
  spaceId: "space-1",
  email: "user@example.test",
  isDeploymentOwner: false,
};

const target: GroupRoutingTarget = {
  groupId: "group-1",
  threadId: "thread-1",
  groupName: "Ops",
  members: [
    { botId: "bot-1", name: "Researcher", role: "Backend" },
    { botId: "bot-2", name: "Writer", role: "Copy" },
  ],
  participationMode: "smart",
  coordinatorBotId: "bot-1",
  routingPolicy: null,
};

function fixture(options: {
  decisions?: string[];
  target?: GroupRoutingTarget;
  runnableBotIds?: Set<string>;
  recent?: Array<{ id: string; role: string; botId: string | null; blocks: unknown }>;
  budget?: GroupRoutingPolicyOverride;
}) {
  const decisions = [...(options.decisions ?? [])];
  const prompts: string[] = [];
  const runtime = {
    describe: () => ({ capabilities: { scripted: false } }),
    run: async function* (request: AgentRunRequest) {
      prompts.push(request.prompt);
      const text = decisions.shift();
      if (text === undefined) throw new Error("model unavailable");
      yield { type: "done" as const, text };
    },
  } as unknown as AgentRuntime;
  const prisma = {
    message: {
      findMany: vi.fn(async () => options.recent ?? []),
    },
    bot: {
      findMany: vi.fn(async () => [
        { id: "bot-1", description: "Backend services" },
        { id: "bot-2", description: "Launch copy" },
      ]),
    },
  } as unknown as PrismaClient;
  const routing = createGroupRouting({
    prisma,
    runtime,
    resolveModel: vi.fn(
      async () =>
        ({
          provider: "test",
          id: "model",
          apiKey: "model-secret",
        }) as AgentRunRequest["model"],
    ),
    secretStore: { load: vi.fn(async () => "{}") } as unknown as Pick<SecretStore, "load">,
    redactionSecrets: ["deployment-secret"],
    billingEnabled: false,
  });
  return {
    routing,
    prompts,
    decisions,
    route: (
      input: {
        text?: string;
        mentions?: Array<string | { kind: "bot"; id: string }>;
        replyToBotId?: string;
      },
      runnableBotIds = new Set(["bot-1", "bot-2"]),
    ) =>
      routing.route({
        actor,
        target: options.target ?? target,
        input,
        runnableBotIds,
      }),
  };
}

describe("group routing", () => {
  it("routes mentions deterministically without a model call", async () => {
    const f = fixture({});
    await expect(f.route({ text: "@Writer please rewrite this" })).resolves.toMatchObject({
      botIds: ["bot-2"],
      namesNobody: false,
      routing: null,
    });
    expect(f.prompts).toEqual([]);
  });

  it("routes a reply to the member whose message it answers", async () => {
    const f = fixture({});
    await expect(f.route({ text: "Thanks", replyToBotId: "bot-2" })).resolves.toMatchObject({
      botIds: ["bot-2"],
      namesNobody: false,
      routing: null,
    });
    expect(f.prompts).toEqual([]);
  });

  it("keeps mentions mode silent without a mention", async () => {
    const f = fixture({ target: { ...target, participationMode: "mentions" } });
    await expect(f.route({ text: "Anyone around?" })).resolves.toMatchObject({
      botIds: [],
      namesNobody: false,
      routing: null,
    });
    expect(f.prompts).toEqual([]);
  });

  it("wakes everyone in everyone mode", async () => {
    const f = fixture({ target: { ...target, participationMode: "everyone" } });
    const result = await f.route({ text: "Quick round" });
    expect(result.botIds).toEqual(["bot-1", "bot-2"]);
    expect(result.namesNobody).toBe(true);
    expect(result.routing).toBeNull();
    expect(f.prompts).toEqual([]);
  });

  it("uses the model decision and redacts secrets from its prompt", async () => {
    const events = captureLogs();
    const f = fixture({
      decisions: [
        JSON.stringify({
          intent: "question",
          responders: [{ botId: "bot-1", reason: "Backend" }],
          expectsReply: true,
        }),
      ],
      recent: [
        {
          id: "message-1",
          role: "user",
          botId: null,
          blocks: [{ kind: "text", text: "deployment-secret vault-secret model-secret" }],
        },
      ],
    });
    const result = await f.route({ text: "How do we fix deployment-secret?" });
    expect(result.botIds).toEqual(["bot-1"]);
    expect(result.routing).toMatchObject({ fallback: false, expectsReply: true });
    expect(f.prompts[0]).not.toContain("deployment-secret");
    expect(f.prompts[0]).not.toContain("vault-secret");
    expect(f.prompts[0]).not.toContain("model-secret");
    expect(events).toContainEqual(
      expect.objectContaining({
        message: "group.routing.decision",
        "group.id": "group-1",
        "group.mode": "smart",
        "routing.decision": "smart",
        "routing.responders": 1,
        "routing.fallback": false,
      }),
    );
    expect(events.some((event) => event.message === "group.routing.fallback")).toBe(false);
    expect(JSON.stringify(events)).not.toContain("How do we fix");
  });

  it("falls back to the default owner when the model fails", async () => {
    const events = captureLogs();
    const f = fixture({ decisions: [] });
    const result = await f.route({ text: "Who owns this?" });
    expect(result.botIds).toEqual(["bot-1"]);
    expect(result.routing).toMatchObject({ fallback: true, expectsReply: true });
    expect(events).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "group.routing.fallback",
        "routing.fallback": true,
        reason: "The default owner could not choose a reply.",
      }),
    );
    expect(JSON.stringify(events)).not.toContain("Who owns this?");
  });

  it("allows chatter to stay silent", async () => {
    const f = fixture({
      decisions: [JSON.stringify({ intent: "chatter", responders: [], expectsReply: false })],
    });
    const result = await f.route({ text: "Thanks everyone" });
    expect(result.botIds).toEqual([]);
    expect(result.routing).toMatchObject({ fallback: false, expectsReply: false });
  });

  it("does not call the model without a runnable default owner", async () => {
    const f = fixture({});
    const result = await f.route({ text: "Who owns this?" }, new Set(["bot-2"]));
    expect(result.botIds).toEqual([]);
    expect(result.routing).toMatchObject({ fallback: true, expectsReply: false });
    expect(f.prompts).toEqual([]);
  });

  it("filters unknown responders and falls back when none remain", async () => {
    const f = fixture({
      decisions: [
        JSON.stringify({
          intent: "question",
          responders: [{ botId: "bot-9", reason: "Unknown" }],
          expectsReply: true,
        }),
      ],
    });
    const result = await f.route({ text: "Who owns this?" });
    expect(result.botIds).toEqual(["bot-1"]);
    expect(result.routing).toMatchObject({ fallback: true });
  });
});
