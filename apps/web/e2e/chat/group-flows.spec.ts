import { expect, test } from "@playwright/test";
import {
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  rpc,
  signup,
} from "../helpers/helpers";

test("starts a group flow and approves its human gate", async ({ page }, testInfo) => {
  const stamp = Date.now();
  await signup(page, `group-flows-${stamp}@rakazo.test`, "password12", "Group Flows");
  await completeOnboarding(page);
  await page.goto("/app");
  await page.waitForURL(/\/app\/[^/]+$/);

  const researcherId = await createNamedBot(page, "Researcher");
  const writerId = await createNamedBot(page, "Writer");
  const group = await rpc<{ id: string }>(page, "groups/create", {
    name: "Support crew",
    botIds: [researcherId, writerId],
    participationMode: "smart",
    coordinatorBotId: researcherId,
  });
  await rpc(page, "sops/create", {
    name: "Support triage",
    description: "Approve the category, then publish the answer.",
    groupId: group.id,
    definition: {
      start: "review",
      nodes: [
        {
          id: "review",
          name: "Review",
          ownerBotId: "human",
          instruction: "Approve the category.",
          doneWhen: "Approved.",
          artifacts: [],
          branches: [{ id: "approve", when: "Approved", next: "publish" }],
        },
        {
          id: "publish",
          name: "Publish",
          ownerBotId: writerId,
          instruction: "Publish the answer.",
          doneWhen: "Posted.",
          artifacts: [],
          branches: [],
        },
      ],
    },
  });

  await page.goto(`/app/g/${group.id}`);
  await expect(page.getByRole("combobox", { name: "Message Support crew" })).toBeVisible();
  const groupPill = page.getByTestId("bot-settings-trigger");
  if ((await groupPill.getAttribute("aria-expanded")) !== "true") await groupPill.click();
  const panel = page.getByTestId("side-panel");
  await panel.getByRole("tab", { name: "Flows" }).click();
  await expect(panel.getByText("Support triage")).toBeVisible();

  await panel.getByRole("button", { name: "Start", exact: true }).click();
  await panel.getByRole("textbox", { name: "What needs doing" }).fill("Where is my refund?");
  await panel.getByRole("button", { name: "Start flow", exact: true }).click();

  await expect(panel.getByText("Review")).toBeVisible();
  await captureScreenshot(page, testInfo, "group-flow-human-gate");
  await panel.getByRole("button", { name: "Approve", exact: true }).click();

  await expect(panel.getByText("Publish")).toBeVisible();
  await captureScreenshot(page, testInfo, "group-flow-next-stage");
});
