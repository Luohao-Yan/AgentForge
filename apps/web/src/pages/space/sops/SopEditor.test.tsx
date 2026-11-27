// @vitest-environment jsdom

import type { Bot } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SopDraft } from "./SopEditor";
import { SopEditor } from "./SopEditor";
import { testBot } from "./sop-test-support";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: (parts: TemplateStringsArray) => parts.join("") }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

const members: Bot[] = [testBot("bot-1", "Researcher"), testBot("bot-2", "Writer")];

function draft(instruction = "Read the request."): SopDraft {
  return {
    name: "Support",
    description: "",
    definition: {
      start: "stage-1",
      nodes: [
        {
          id: "stage-1",
          name: "Intake",
          ownerBotId: "bot-1",
          instruction,
          doneWhen: "Classified.",
          artifacts: [],
          branches: [],
        },
      ],
    },
  };
}

function setValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

let container: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
});

async function mount(onSave = vi.fn(), value = draft()) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <SopEditor
        draft={value}
        members={members}
        pending={false}
        error={null}
        onSave={onSave}
        onCancel={() => undefined}
      />,
    ),
  );
  return { container: container!, onSave };
}

describe("SopEditor", () => {
  it("shows the tree and blocks a save until a stage is complete", async () => {
    const { container: host } = await mount(vi.fn(), draft(""));
    expect(
      host.querySelector<HTMLInputElement>('[data-testid="sop-stage-stage-1"] input')?.value,
    ).toBe("Intake");
    expect(host.textContent).toContain("Researcher");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "Describe what this stage does.",
    );
    expect(
      [...host.querySelectorAll("button")].find((button) => button.textContent === "Save flow"),
    ).toHaveProperty("disabled", true);
  });

  it("adds a stage and saves the branch that reaches it", async () => {
    const { container: host, onSave } = await mount();
    const addStage = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Add stage",
    )!;
    await act(async () => addStage.click());
    const nextStage = host.querySelector<HTMLElement>('[data-testid="sop-stage-stage-2"]')!;
    expect(nextStage).not.toBeNull();
    await act(async () => {
      setValue(nextStage.querySelector("textarea")!, "Write the answer.");
      setValue(
        nextStage.querySelector<HTMLInputElement>('input[aria-label="Done when"]')!,
        "The answer is posted.",
      );
    });
    expect(
      [...host.querySelectorAll("button")].find((button) => button.textContent === "Save flow"),
    ).toHaveProperty("disabled", false);
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "Save flow")!
        .click(),
    );
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Support",
        definition: expect.objectContaining({
          nodes: expect.arrayContaining([
            expect.objectContaining({
              id: "stage-1",
              branches: [expect.objectContaining({ next: "stage-2" })],
            }),
            expect.objectContaining({ id: "stage-2", instruction: "Write the answer." }),
          ]),
        }),
      }),
    );
  });

  it("removes a leaf stage and its incoming branch", async () => {
    const { container: host } = await mount();
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "Add stage")!
        .click(),
    );
    const nextStage = host.querySelector<HTMLElement>('[data-testid="sop-stage-stage-2"]')!;
    await act(async () =>
      nextStage.querySelector<HTMLButtonElement>('button[aria-label="Remove stage"]')!.click(),
    );
    expect(host.querySelector('[data-testid="sop-stage-stage-2"]')).toBeNull();
    expect(host.textContent).not.toContain("Next stage");
  });

  it("adds a branch to another stage", async () => {
    const value = draft();
    value.definition.nodes.push({
      id: "stage-2",
      name: "Publish",
      ownerBotId: "bot-2",
      instruction: "Publish it.",
      doneWhen: "Published.",
      artifacts: [],
      branches: [],
    });
    const { container: host } = await mount(vi.fn(), value);
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "Add branch")!
        .click(),
    );
    expect(host.querySelector<HTMLInputElement>('[aria-label="Branch outcome"]')?.value).toBe(
      "Done",
    );
    expect(host.textContent).toContain("Publish");
  });
});
