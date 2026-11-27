import { GROUP_ROUTING_DEFAULTS } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { mergeGroupRoutingPolicy, smartRoutingUnavailableReason } from "./group-routing.policy.js";

describe("mergeGroupRoutingPolicy", () => {
  it("uses the shared defaults for a group with no override", () => {
    const policy = mergeGroupRoutingPolicy({
      id: "group-1",
      participationMode: "smart",
      coordinatorBotId: "bot-1",
    });
    expect(policy).toMatchObject({
      mode: "smart",
      coordinatorBotId: "bot-1",
      maxResponders: GROUP_ROUTING_DEFAULTS.maxResponders,
      historyWindow: GROUP_ROUTING_DEFAULTS.historyWindow,
      timeoutMs: GROUP_ROUTING_DEFAULTS.timeoutMs,
      fallback: GROUP_ROUTING_DEFAULTS.fallback,
      guidance: GROUP_ROUTING_DEFAULTS.guidance,
    });
  });

  it("applies the group's override without changing its mode or coordinator", () => {
    const policy = mergeGroupRoutingPolicy(
      { id: "group-1", participationMode: "smart", coordinatorBotId: "bot-1" },
      { maxResponders: 3, historyWindow: 5, timeoutMs: 5_000, fallback: "silence" },
    );
    expect(policy).toMatchObject({
      mode: "smart",
      coordinatorBotId: "bot-1",
      maxResponders: 3,
      historyWindow: 5,
      timeoutMs: 5_000,
      fallback: "silence",
    });
  });

  it("falls back to mentions for an unknown stored mode", () => {
    const policy = mergeGroupRoutingPolicy({
      id: "group-1",
      participationMode: "broken",
      coordinatorBotId: null,
    });
    expect(policy.mode).toBe("mentions");
  });
});

describe("smartRoutingUnavailableReason", () => {
  const policy = mergeGroupRoutingPolicy({
    id: "group-1",
    participationMode: "smart",
    coordinatorBotId: "bot-1",
  });

  it("requires a default owner", () => {
    expect(
      smartRoutingUnavailableReason({ ...policy, coordinatorBotId: null }, new Set(["bot-1"])),
    ).toContain("default owner");
  });

  it("requires the default owner to have a runnable model", () => {
    expect(smartRoutingUnavailableReason(policy, new Set())).toContain("connected model");
  });

  it("does not require a default owner outside smart mode", () => {
    expect(
      smartRoutingUnavailableReason({ ...policy, mode: "mentions" }, new Set()),
    ).toBeUndefined();
  });
});
