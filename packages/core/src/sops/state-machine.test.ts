import { describe, expect, it } from "vitest";
import {
  assertSopRunTransition,
  assertSopStepTransition,
  canTransitionSopRun,
  canTransitionSopStep,
  sopNodeIsHuman,
  sopPathAfterReject,
} from "./state-machine.js";

describe("SOP step transitions", () => {
  it("allows the normal stage progression", () => {
    expect(canTransitionSopStep("pending", "running")).toBe(true);
    expect(canTransitionSopStep("running", "completed")).toBe(true);
    expect(canTransitionSopStep("running", "needs_review")).toBe(true);
    expect(canTransitionSopStep("running", "timed_out")).toBe(true);
    expect(canTransitionSopStep("waiting_human", "completed")).toBe(true);
    expect(canTransitionSopStep("waiting_human", "rejected")).toBe(true);
  });

  it("allows a rejected or reviewed stage to resume", () => {
    expect(canTransitionSopStep("rejected", "running")).toBe(true);
    expect(canTransitionSopStep("needs_review", "running")).toBe(true);
    expect(canTransitionSopStep("timed_out", "running")).toBe(true);
  });

  it("rejects transitions out of a terminal stage", () => {
    expect(canTransitionSopStep("completed", "running")).toBe(false);
    expect(canTransitionSopStep("cancelled", "running")).toBe(false);
    expect(canTransitionSopStep("pending", "completed")).toBe(false);
  });

  it("throws on an illegal transition", () => {
    expect(() => assertSopStepTransition("completed", "running")).toThrow(
      "Illegal SOP step transition completed -> running.",
    );
  });
});

describe("SOP run transitions", () => {
  it("moves between running and waiting for a person", () => {
    expect(canTransitionSopRun("running", "waiting_human")).toBe(true);
    expect(canTransitionSopRun("waiting_human", "running")).toBe(true);
    expect(canTransitionSopRun("running", "completed")).toBe(true);
    expect(canTransitionSopRun("waiting_human", "failed")).toBe(true);
  });

  it("rejects transitions out of a terminal run", () => {
    expect(canTransitionSopRun("completed", "running")).toBe(false);
    expect(canTransitionSopRun("cancelled", "running")).toBe(false);
    expect(canTransitionSopRun("failed", "completed")).toBe(false);
    expect(() => assertSopRunTransition("failed", "running")).toThrow(
      "Illegal SOP run transition failed -> running.",
    );
  });
});

describe("sopNodeIsHuman", () => {
  it("recognises the human owner and nothing else", () => {
    expect(sopNodeIsHuman({ ownerBotId: "human" })).toBe(true);
    expect(sopNodeIsHuman({ ownerBotId: "bot-1" })).toBe(false);
  });
});

describe("sopPathAfterReject", () => {
  it("drops the rejected stage from the path", () => {
    expect(sopPathAfterReject(["intake", "review", "publish"])).toEqual(["intake", "review"]);
    expect(sopPathAfterReject([])).toEqual([]);
  });
});
