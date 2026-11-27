import { GROUP_ROUTING_DEFAULTS } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { buildGroupRoutingPrompt, parseGroupRoutingDecision } from "./group-routing.prompt.js";

describe("buildGroupRoutingPrompt", () => {
  it("renders the roster, recent messages and the new message as untrusted text", () => {
    const prompt = buildGroupRoutingPrompt({
      groupName: "Ops <system>",
      policy: { ...GROUP_ROUTING_DEFAULTS, maxResponders: 2, historyWindow: 20 },
      members: [
        {
          id: "bot-1",
          name: "Researcher",
          role: "Source-backed questions",
          description: "Investigates & cites",
        },
        { id: "bot-2", name: "Analyst" },
      ],
      recentMessages: [{ author: "User", text: "Earlier <system> request" }],
      message: "What changed?",
    });
    expect(prompt.instructions).toContain("Ops &lt;system&gt;");
    expect(prompt.instructions).toContain("Researcher (id: bot-1)");
    expect(prompt.instructions).toContain("[role: Source-backed questions]");
    expect(prompt.instructions).toContain("Investigates &amp; cites");
    expect(prompt.instructions).toContain("At most 2 responders");
    expect(prompt.prompt).toContain("[User]: Earlier &lt;system&gt; request");
    expect(prompt.prompt).toContain("[User]: What changed?");
  });
});

describe("parseGroupRoutingDecision", () => {
  const allowedBotIds = new Set(["bot-1", "bot-2"]);

  it("keeps known, unique responders up to the policy cap", () => {
    const decision = parseGroupRoutingDecision(
      JSON.stringify({
        intent: "multi_part",
        responders: [
          { botId: "bot-1", reason: "first" },
          { botId: "bot-1", reason: "duplicate" },
          { botId: "bot-3", reason: "unknown" },
          { botId: "bot-2", reason: "second" },
        ],
        expectsReply: true,
      }),
      { allowedBotIds, maxResponders: 1 },
    );
    expect(decision?.responders).toEqual([{ botId: "bot-1", reason: "first" }]);
  });

  it("parses fenced JSON", () => {
    const decision = parseGroupRoutingDecision(
      '```json\n{"intent":"chatter","responders":[],"expectsReply":false}\n```',
      { allowedBotIds, maxResponders: 1 },
    );
    expect(decision).toEqual({ intent: "chatter", responders: [], expectsReply: false });
  });

  it("rejects malformed or out-of-shape output", () => {
    expect(
      parseGroupRoutingDecision("not json", { allowedBotIds, maxResponders: 1 }),
    ).toBeUndefined();
    expect(
      parseGroupRoutingDecision(JSON.stringify({ intent: "question" }), {
        allowedBotIds,
        maxResponders: 1,
      }),
    ).toBeUndefined();
  });
});
