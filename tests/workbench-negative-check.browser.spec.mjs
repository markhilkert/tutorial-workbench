import { expect, test } from "playwright/test";

test("mismatched negative Check evidence preserves a current pass", async ({
  page,
}) => {
  await page.goto("/?course=negative-check-mismatch");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const check = first.getByRole("button", { name: "Check first" });

  await check.click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      verification: {
        passed: true,
        source: "one",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "current pass",
      },
    }),
  );
  await expect(first).toContainText("Current source verified.");
  await expect(first.getByLabel("Save status first")).toContainText(
    "Saved in this browser.",
  );

  await check.click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      stdout: "unmatched failure evidence",
      verification: {
        passed: false,
        source: "one",
        exerciseRevision: 1,
        checkRevision: 2,
        executionKey: "synthetic-v1",
        evidence: "mismatched check revision",
      },
    }),
  );
  await expect(first).toContainText("Current source verified.");

  const stored = await page.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft("negative-check-mismatch", "first");
    } finally {
      store.close();
    }
  });
  expect(stored.verification).toMatchObject({
    passed: true,
    evidence: "current pass",
  });
});

test("matching negative Check clears a pass saved during the recheck", async ({
  page,
}) => {
  await page.goto("/?course=negative-check-save-race");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const check = first.getByRole("button", { name: "Check first" });

  await page.evaluate(() => window.demo.pauseNextSave());
  await check.click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      verification: {
        passed: true,
        source: "one",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "earlier pass",
      },
    }),
  );
  await expect
    .poll(() => page.evaluate(() => window.demo.savePaused()))
    .toBe(true);
  await expect(first).toContainText("Current source verified.");

  await check.click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      stdout: "failed recheck",
      verification: {
        passed: false,
        source: "one",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "failed recheck",
      },
    }),
  );
  await expect(first).toContainText("failed recheck");
  await expect(first).not.toContainText("Current source verified.");

  await page.evaluate(() => window.demo.releaseSave());
  await expect(first.getByLabel("Save status first")).toContainText(
    "Saved in this browser.",
  );
  const stored = await page.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft("negative-check-save-race", "first");
    } finally {
      store.close();
    }
  });
  expect(stored.verification).toBeUndefined();

  await first.getByRole("textbox", { name: "Source first" }).fill("new source");
  await expect(first).toContainText(
    "Earlier submission was verified; current edits are unverified.",
  );
});
