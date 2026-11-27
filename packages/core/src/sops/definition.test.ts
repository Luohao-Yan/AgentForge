import type { SopDefinition } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { nextSopNode, sopNodeById, validateSopDefinition } from "./definition.js";

const allowedOwnerBotIds = new Set(["bot-1", "bot-2"]);

function node(
  id: string,
  ownerBotId: string,
  branches: Array<{ id: string; when: string; next: string }> = [],
) {
  return {
    id,
    name: id,
    ownerBotId,
    instruction: `${id} instruction`,
    doneWhen: `${id} done`,
    artifacts: [],
    branches,
  };
}

function definition(nodes: SopDefinition["nodes"], start = nodes[0]?.id ?? "intake"): SopDefinition {
  return { start, nodes };
}

describe("validateSopDefinition", () => {
  it("accepts a tree whose nodes each have at most one parent", () => {
    const issues = validateSopDefinition(
      definition([
        node("intake", "bot-1", [{ id: "ok", when: "complete", next: "review" }]),
        node("review", "human", [{ id: "approve", when: "approved", next: "publish" }]),
        node("publish", "bot-2"),
      ]),
      { allowedOwnerBotIds },
    );
    expect(issues).toEqual([]);
  });

  it("reports duplicate node ids", () => {
    const issues = validateSopDefinition(
      definition([node("intake", "bot-1"), node("intake", "bot-1")]),
      { allowedOwnerBotIds },
    );
    expect(issues).toContainEqual({
      path: "nodes.1.id",
      message: 'Duplicate node id "intake".',
    });
  });

  it("requires the start node to exist", () => {
    const issues = validateSopDefinition(definition([node("intake", "bot-1")], "missing"), {
      allowedOwnerBotIds,
    });
    expect(issues).toContainEqual({
      path: "start",
      message: "Start must name an existing node.",
    });
  });

  it("rejects a branch that points at an unknown node", () => {
    const issues = validateSopDefinition(
      definition([node("intake", "bot-1", [{ id: "ok", when: "complete", next: "missing" }])]),
      { allowedOwnerBotIds },
    );
    expect(issues).toContainEqual({
      path: "nodes.intake.branches.0.next",
      message: 'Unknown next node "missing".',
    });
  });

  it("rejects duplicate branch ids on one node", () => {
    const issues = validateSopDefinition(
      definition([
        node("intake", "bot-1", [
          { id: "ok", when: "first", next: "review" },
          { id: "ok", when: "second", next: "review" },
        ]),
        node("review", "bot-2"),
      ]),
      { allowedOwnerBotIds },
    );
    expect(issues).toContainEqual({
      path: "nodes.intake.branches.1.id",
      message: 'Duplicate branch id "ok".',
    });
  });

  it("rejects a node with more than one parent", () => {
    const issues = validateSopDefinition(
      definition([
        node("intake", "bot-1", [{ id: "ok", when: "complete", next: "shared" }]),
        node("review", "bot-1", [{ id: "ok", when: "complete", next: "shared" }]),
        node("shared", "bot-2"),
      ]),
      { allowedOwnerBotIds },
    );
    expect(issues).toContainEqual({
      path: "nodes.shared",
      message: 'Node "shared" has more than one parent.',
    });
  });

  it("allows two branches of one node to meet again", () => {
    const issues = validateSopDefinition(
      definition([
        node("intake", "bot-1", [
          { id: "ready", when: "clear", next: "review" },
          { id: "urgent", when: "urgent", next: "review" },
        ]),
        node("review", "bot-2"),
      ]),
      { allowedOwnerBotIds },
    );
    expect(issues).toEqual([]);
  });

  it("rejects a cycle", () => {
    const issues = validateSopDefinition(
      definition([
        node("intake", "bot-1", [{ id: "ok", when: "complete", next: "review" }]),
        node("review", "bot-2", [{ id: "back", when: "revise", next: "intake" }]),
      ]),
      { allowedOwnerBotIds },
    );
    expect(issues).toContainEqual({ path: "nodes", message: "SOP must not contain a cycle." });
  });

  it("rejects a node unreachable from the start", () => {
    const issues = validateSopDefinition(
      definition([node("intake", "bot-1"), node("orphan", "bot-1")]),
      { allowedOwnerBotIds },
    );
    expect(issues).toContainEqual({
      path: "nodes.orphan",
      message: "Node is not reachable from the start.",
    });
  });

  it("allows the human owner and rejects an owner outside the group", () => {
    const issues = validateSopDefinition(
      definition([node("intake", "human"), node("review", "bot-9")]),
      { allowedOwnerBotIds },
    );
    expect(issues).toContainEqual({
      path: "nodes.review.ownerBotId",
      message: "Owner must be a group member or human.",
    });
    expect(issues.filter((issue) => issue.path === "nodes.intake.ownerBotId")).toEqual([]);
  });
});

describe("sopNodeById", () => {
  it("finds a node and returns undefined for an unknown id", () => {
    const sop = definition([node("intake", "bot-1")]);
    expect(sopNodeById(sop, "intake")?.id).toBe("intake");
    expect(sopNodeById(sop, "missing")).toBeUndefined();
  });
});

describe("nextSopNode", () => {
  const sop = definition([
    node("intake", "bot-1", [{ id: "ok", when: "complete", next: "review" }]),
    node("review", "human"),
  ]);

  it("returns the node the chosen branch leads to", () => {
    const result = nextSopNode(sop, "intake", "ok");
    expect(result).toMatchObject({ ok: true, node: { id: "review" } });
  });

  it("ends the SOP when the node has no branches", () => {
    expect(nextSopNode(sop, "review", undefined)).toEqual({ ok: true });
  });

  it("requires a branch when the node declares one", () => {
    expect(nextSopNode(sop, "intake", undefined)).toEqual({
      ok: false,
      message: "Choose one of this node's branches.",
    });
  });

  it("rejects an unknown branch", () => {
    expect(nextSopNode(sop, "intake", "missing")).toEqual({
      ok: false,
      message: "That branch is not declared on this node.",
    });
  });

  it("reports a node missing from the definition", () => {
    expect(nextSopNode(sop, "missing", "ok")).toEqual({
      ok: false,
      message: "The current node is missing from the definition.",
    });
  });
});
