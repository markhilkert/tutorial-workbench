import { expect, test } from "playwright/test";

const editorText = (editor) =>
  editor.evaluate((element) =>
    element instanceof HTMLTextAreaElement
      ? element.value
      : element.textContent,
  );

test("operation presence and run-only draft persistence", async ({ page }) => {
  await page.goto("/runtime-ownership.html");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const block = page.locator("#run-only");
  await expect(
    block.getByRole("button", { name: "Run run-only" }),
  ).toBeVisible();
  await expect(
    block.getByRole("button", { name: "Format run-only" }),
  ).toBeVisible();
  await expect(
    block.getByRole("button", { name: "Check run-only" }),
  ).toHaveCount(0);

  await block
    .getByRole("textbox", { name: "Source run-only" })
    .fill("SELECT 2");
  await expect
    .poll(() => page.evaluate(() => window.runtimeOwnership.loadRunOnly()))
    .toMatchObject({ source: "SELECT 2" });
  const draft = await page.evaluate(() =>
    window.runtimeOwnership.loadRunOnly(),
  );
  expect(draft).not.toHaveProperty("verification");
  await page.evaluate(() => window.runtimeOwnership.remountRunOnly());
  await expect
    .poll(() => editorText(block.getByRole("textbox", { name: "Source run-only" })))
    .toBe("SELECT 2");
  const backup = JSON.parse(
    await page.evaluate(() => window.runtimeOwnership.exportBackup()),
  );
  expect(backup.schemaVersion).toBe(2);
  expect(
    backup.drafts.find((entry) => entry.blockId === "run-only"),
  ).not.toHaveProperty("verification");
});

test("Check identity comes from runtime and rejects proof from another harness", async ({
  page,
}) => {
  await page.goto("/runtime-ownership.html");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const matching = page.locator("#matching");
  const changed = page.locator("#changed");
  await expect(matching).toContainText("Current source verified.");
  await expect(changed).not.toContainText("Current source verified.");
  await changed.getByRole("button", { name: "Check changed" }).click();
  await expect(changed).toContainText("Current source verified.");
  expect(
    await page.evaluate(() => window.runtimeOwnership.checkRequests()),
  ).toEqual([
    {
      source: "SELECT 1",
      exerciseRevision: 1,
      checkRevision: 2,
    },
  ]);
});
