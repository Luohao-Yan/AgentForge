import type { SopDefinition } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { buildSopStagePrompt } from "./prompt.js";

const definition: SopDefinition = {
  start: "intake",
  nodes: [
    {
      id: "intake",
      name: "Intake <triage>",
      ownerBotId: "bot-1",
      instruction: "Read the request & classify it.\nAsk only what is missing.",
      doneWhen: "The request has a category.",
      artifacts: [],
      branches: [
        { id: "ok", when: "The category is clear", next: "review" },
        { id: "blocked", when: "A fact is missing", next: "review" },
      ],
    },
    {
      id: "review",
      name: "Review",
      ownerBotId: "human",
      instruction: "Approve the category.",
      doneWhen: "Approved.",
      artifacts: [],
      branches: [],
    },
  ],
};

describe("buildSopStagePrompt", () => {
  it("carries the request, stage instructions and branches with untrusted text escaped", () => {
    const result = buildSopStagePrompt({
      sopName: "Support <triage>",
      definition,
      node: definition.nodes[0]!,
      request: "Refund order <42>",
      history: [],
    });
    expect(result.instructions).toContain("Support &lt;triage&gt;");
    expect(result.instructions).toContain("Intake &lt;triage&gt;");
    expect(result.prompt).toContain("Refund order &lt;42&gt;");
    expect(result.prompt).toContain("Read the request &amp; classify it.");
    expect(result.prompt).toContain("ok: The category is clear -> review");
    expect(result.prompt).toContain("blocked: A fact is missing -> review");
    expect(result.prompt).not.toContain("(none; this stage ends the SOP)");
  });

  it("summarises completed stages with their artifacts", () => {
    const result = buildSopStagePrompt({
      sopName: "Support",
      definition,
      node: definition.nodes[1]!,
      request: "Refund order 42",
      history: [
        {
          stepId: "intake",
          name: "Intake",
          summary: "Classified as <refund>",
          artifacts: ["ticket.md", "notes & logs.txt"],
        },
      ],
    });
    expect(result.prompt).toContain(
      "- Intake (intake): Classified as &lt;refund&gt; [ticket.md, notes &amp; logs.txt]",
    );
  });

  it("says the stage ends the SOP when it has no branches", () => {
    const result = buildSopStagePrompt({
      sopName: "Support",
      definition,
      node: definition.nodes[1]!,
      request: "Refund order 42",
      history: [],
    });
    expect(result.prompt).toContain("(none; this stage ends the SOP)");
    expect(result.instructions).toContain("omit branchId; the SOP ends");
  });

  it("escapes newlines in the handoff message shown in the group", () => {
    const result = buildSopStagePrompt({
      sopName: "Support",
      definition,
      node: definition.nodes[0]!,
      request: "Refund order 42",
      history: [],
    });
    expect(result.handoffMessage).toBe(
      "Intake &lt;triage&gt;\nRead the request &amp; classify it.\\nAsk only what is missing.",
    );
  });
});
