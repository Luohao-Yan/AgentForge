import type { SopDefinition } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  addSopBranch,
  addSopChild,
  createSopDefinition,
  layoutSopTree,
  moveSopNode,
  removeSopBranch,
  removeSopNode,
  sopEditorIssues,
  updateSopBranch,
} from "./sop-definition";
import { testBot } from "./sop-test-support";

const members = [testBot("bot-1", "Researcher"), testBot("bot-2", "Writer")];

function twoStages(): SopDefinition {
  const created = addSopChild(createSopDefinition("bot-1"), "stage-1", "bot-2");
  return created.definition;
}

describe("SOP definition editing", () => {
  it("creates a valid first stage", () => {
    const definition = createSopDefinition("bot-1");
    expect(definition.start).toBe("stage-1");
    expect(definition.nodes).toHaveLength(1);
  });

  it("adds a stage with a branch from its parent", () => {
    const definition = twoStages();
    expect(definition.nodes.map((node) => node.id)).toEqual(["stage-1", "stage-2"]);
    expect(definition.nodes[0]!.branches).toEqual([
      { id: "branch-1", when: "Done", next: "stage-2" },
    ]);
  });

  it("needs another stage before a branch can be added", () => {
    expect(addSopBranch(createSopDefinition("bot-1"), "stage-1")).toEqual({
      error: "Add another stage before adding a branch.",
    });
    expect(addSopBranch(twoStages(), "stage-1")).toMatchObject({ definition: expect.anything() });
  });

  it("updates and removes a branch", () => {
    const updated = updateSopBranch(twoStages(), "stage-1", "branch-1", {
      when: "Ready",
      next: "stage-2",
    });
    expect(updated.nodes[0]!.branches[0]!.when).toBe("Ready");
    expect(removeSopBranch(updated, "stage-1", "branch-1").nodes[0]!.branches).toEqual([]);
  });

  it("removes only a leaf stage", () => {
    const definition = twoStages();
    expect(removeSopNode(definition, "stage-1")).toEqual({
      error: "The first stage cannot be removed.",
    });
    expect(removeSopNode(definition, "stage-2")).toMatchObject({
      definition: expect.objectContaining({ nodes: [expect.objectContaining({ id: "stage-1" })] }),
    });
    expect(removeSopNode(definition, "stage-2")).toMatchObject({
      definition: expect.objectContaining({
        nodes: [expect.objectContaining({ branches: [] })],
      }),
    });
  });

  it("refuses to remove a stage that still has branches", () => {
    const definition = twoStages();
    const withBranch = addSopChild(definition, "stage-2", "bot-1").definition;
    expect(removeSopNode(withBranch, "stage-2")).toEqual({
      error: "Remove this stage's branches before removing it.",
    });
  });

  it("moves a stage by reordering its parent's branches", () => {
    const definition: SopDefinition = {
      start: "stage-1",
      nodes: [
        {
          id: "stage-1",
          name: "Intake",
          ownerBotId: "bot-1",
          instruction: "Read",
          doneWhen: "Read",
          artifacts: [],
          branches: [
            { id: "first", when: "First", next: "stage-2" },
            { id: "second", when: "Second", next: "stage-3" },
          ],
        },
        {
          id: "stage-2",
          name: "Two",
          ownerBotId: "bot-1",
          instruction: "Two",
          doneWhen: "Two",
          artifacts: [],
          branches: [],
        },
        {
          id: "stage-3",
          name: "Three",
          ownerBotId: "bot-1",
          instruction: "Three",
          doneWhen: "Three",
          artifacts: [],
          branches: [],
        },
      ],
    };
    expect(
      moveSopNode(definition, "stage-2", 1).nodes[0]!.branches.map((branch) => branch.next),
    ).toEqual(["stage-3", "stage-2"]);
    expect(moveSopNode(definition, "stage-2", -1)).toBe(definition);
    expect(moveSopNode(definition, "stage-1", 1)).toBe(definition);
  });

  it("lays stages out depth first and shows unreachable ones at the top", () => {
    const definition = twoStages();
    definition.nodes.push({
      id: "stage-9",
      name: "Orphan",
      ownerBotId: "bot-1",
      instruction: "Orphan",
      doneWhen: "Orphan",
      artifacts: [],
      branches: [],
    });
    expect(layoutSopTree(definition).map((row) => [row.node.id, row.depth])).toEqual([
      ["stage-1", 0],
      ["stage-2", 1],
      ["stage-9", 0],
    ]);
  });

  it("reports schema problems and owners outside the group", () => {
    const definition = createSopDefinition("bot-9");
    const issues = sopEditorIssues(definition, members);
    expect(issues).toContain("Describe what this stage does.");
    expect(issues).toContain("Say when this stage is done.");
    expect(issues).toContain("Owner must be a group member or human.");
  });
});
