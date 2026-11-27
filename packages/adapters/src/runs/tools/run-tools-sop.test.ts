import { beforeEach, describe, expect, it, vi } from "vitest";
import { completeSopStage } from "../../sops/sop-run.js";
import { sopTools } from "./run-tools-sop.js";

vi.mock("../../sops/sop-run.js", () => ({ completeSopStage: vi.fn() }));

function context(overrides: Record<string, unknown> = {}) {
  return {
    deps: {},
    run: { id: "run-1", spaceId: "space-1" },
    thread: { groupId: "group-1" as string | null },
    bot: { id: "bot-1" },
    secrets: ["sk-secret"],
    state: { handedOff: false },
    ...overrides,
  };
}

function call(args: Record<string, unknown>) {
  return { args, finish: vi.fn((value: unknown) => value) };
}

describe("complete_stage", () => {
  beforeEach(() => {
    vi.mocked(completeSopStage).mockReset();
    vi.mocked(completeSopStage).mockResolvedValue({
      ok: true,
      status: "completed",
      nextStepId: "review",
    });
  });

  it("refuses outside a group", async () => {
    const ctx = context({ thread: { groupId: null } });
    const finished = call({ summary: "Done" });
    await expect(sopTools.complete_stage!(ctx as never, finished as never)).resolves.toEqual({
      error: "complete_stage is only available inside a group SOP.",
    });
    expect(completeSopStage).not.toHaveBeenCalled();
  });

  it("requires a summary", async () => {
    const ctx = context();
    const finished = call({ summary: "   " });
    await expect(sopTools.complete_stage!(ctx as never, finished as never)).resolves.toEqual({
      error: "summary is required",
    });
    expect(completeSopStage).not.toHaveBeenCalled();
  });

  it("redacts secrets and records the stage", async () => {
    const ctx = context();
    const finished = call({
      summary: "Used sk-secret",
      artifacts: ["sk-secret/report.md"],
      branchId: " ready ",
    });
    await expect(sopTools.complete_stage!(ctx as never, finished as never)).resolves.toMatchObject({
      ok: true,
      status: "completed",
      nextStepId: "review",
    });
    expect(completeSopStage).toHaveBeenCalledWith(expect.anything(), {
      runId: "run-1",
      spaceId: "space-1",
      groupId: "group-1",
      botId: "bot-1",
      summary: "Used [redacted]",
      artifacts: ["[redacted]/report.md"],
      branchId: "ready",
    });
    expect(ctx.state.handedOff).toBe(true);
  });

  it("rejects malformed artifacts", async () => {
    const ctx = context();
    await expect(
      sopTools.complete_stage!(ctx as never, call({ summary: "Done", artifacts: "a.md" }) as never),
    ).resolves.toEqual({ error: "artifacts must be a list of strings" });
    await expect(
      sopTools.complete_stage!(ctx as never, call({ summary: "Done", artifacts: [""] }) as never),
    ).resolves.toEqual({ error: "artifacts must be a list of non-empty strings" });
    expect(completeSopStage).not.toHaveBeenCalled();
  });

  it("turns a refused stage into a tool error", async () => {
    vi.mocked(completeSopStage).mockRejectedValueOnce(new Error("not a stage"));
    const ctx = context();
    await expect(
      sopTools.complete_stage!(ctx as never, call({ summary: "Done" }) as never),
    ).rejects.toThrow("not a stage");
  });
});
