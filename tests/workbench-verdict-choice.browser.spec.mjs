import { expect, test } from "playwright/test";
import { readFile } from "node:fs/promises";

const checkEvidence = (source, passed, label) => ({
  passed,
  source,
  exerciseRevision: 1,
  checkRevision: 1,
  executionKey: "synthetic-v1",
  evidence: label,
});

async function seedStoredChoices(page, courseId, alternativeSource = "one") {
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const outcomes = await page.evaluate(
    async ({ courseId, alternativeSource }) => {
      const store = await window.demo.newStore();
      const base = {
        courseId,
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        expectedRevision: 0,
      };
      try {
        return [
          await store.saveDraft({
            ...base,
            source: "one",
            verification: {
              passed: true,
              source: "one",
              exerciseRevision: 1,
              checkRevision: 1,
              executionKey: "synthetic-v1",
              evidence: "first pass",
            },
          }),
          await store.saveDraft({
            ...base,
            source: alternativeSource,
            verification: {
              passed: true,
              source: alternativeSource,
              exerciseRevision: 1,
              checkRevision: 1,
              executionKey: "synthetic-v1",
              evidence: "second pass",
            },
          }),
        ];
      } finally {
        store.close();
      }
    },
    { courseId, alternativeSource },
  );
  expect(outcomes[0].status).toBe("saved");
  expect(outcomes[1].status).toBe("conflict");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  await expect(first).toContainText("Current source verified.");
  return first;
}

async function failCurrentCheck(page, source = "one") {
  await page.evaluate(
    (verification) =>
      window.demo.complete("first", "check", {
        kind: "success",
        stdout: "test checks::one ... FAILED",
        verification,
      }),
    checkEvidence(source, false, "newer failed check"),
  );
}

async function exportedFirstDraft(page, first) {
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 3000 }),
    first.getByRole("button", { name: "Export backup for first" }).click(),
  ]);
  const backup = JSON.parse(await readFile(await download.path(), "utf8"));
  return backup.drafts.find((draft) => draft.blockId === "first");
}

test("failed Check wins over a pending same-source stored choice", async ({
  page,
}) => {
  const first = await seedStoredChoices(page, "verdict-choice-pending");
  const check = first.getByRole("button", { name: "Check first" });
  await page.evaluate(() => window.demo.pauseNextResolve());
  await check.click();
  await first.getByRole("button", { name: "Use stored alternative 1" }).click();
  await expect
    .poll(() => page.evaluate(() => window.demo.resolvePaused()))
    .toBe(true);
  await failCurrentCheck(page);
  await expect(first).not.toContainText("Current source verified.");
  await page.evaluate(() => window.demo.releaseResolve());
  await expect(first.getByLabel("Draft choices first")).not.toContainText(
    "Applying draft choice",
  );
  await expect(first).not.toContainText("Current source verified.");
  const exported = await exportedFirstDraft(page, first);
  expect(exported.source).toBe("one");
  expect(exported.verification).toBeUndefined();
  await expect(first.getByLabel("Save status first")).toContainText(
    "Saved in this browser.",
  );
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await expect(
    page.getByRole("group", { name: "first workbench" }),
  ).not.toContainText("Current source verified.");
});

test("failed Check keeps a later same-source historical choice unverified until a new pass", async ({
  page,
}) => {
  const first = await seedStoredChoices(page, "verdict-choice-later");
  const check = first.getByRole("button", { name: "Check first" });
  await check.click();
  await failCurrentCheck(page);
  await expect(first).not.toContainText("Current source verified.");
  await expect(first.getByLabel("Save status first")).toContainText(
    "Saved in this browser.",
  );

  await first.getByRole("button", { name: "Use stored alternative 1" }).click();
  await expect(first.getByLabel("Draft choices first")).not.toContainText(
    "Applying draft choice",
  );
  await expect(first).not.toContainText("Current source verified.");
  expect((await exportedFirstDraft(page, first)).verification).toBeUndefined();

  await check.click();
  await page.evaluate(
    (verification) =>
      window.demo.complete("first", "check", {
        kind: "success",
        verification,
      }),
    checkEvidence("one", true, "later pass"),
  );
  await expect(first).toContainText("Current source verified.");
});

test("a new mount can deliberately select retained historical pass evidence", async ({
  page,
}) => {
  const first = await seedStoredChoices(page, "verdict-choice-new-mount");
  await first.getByRole("button", { name: "Check first" }).click();
  await failCurrentCheck(page);
  await expect(first.getByLabel("Save status first")).toContainText(
    "Saved in this browser.",
  );
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const remounted = page.getByRole("group", { name: "first workbench" });
  await expect(remounted).not.toContainText("Current source verified.");

  await remounted
    .getByRole("button", { name: "Use stored alternative 1" })
    .click();
  await expect(remounted.getByLabel("Draft choices first")).not.toContainText(
    "Applying draft choice",
  );
  await expect(remounted).toContainText("Current source verified.");
  expect(
    (await exportedFirstDraft(page, remounted)).verification,
  ).toMatchObject({
    source: "one",
    evidence: "second pass",
  });
});

test("a different-source stored choice keeps its pass after an older source fails", async ({
  page,
}) => {
  const first = await seedStoredChoices(
    page,
    "verdict-choice-different",
    "two",
  );
  const check = first.getByRole("button", { name: "Check first" });
  await page.evaluate(() => window.demo.pauseNextResolve());
  await check.click();
  await first.getByRole("button", { name: "Use stored alternative 1" }).click();
  await expect
    .poll(() => page.evaluate(() => window.demo.resolvePaused()))
    .toBe(true);
  await failCurrentCheck(page);
  await page.evaluate(() => window.demo.releaseResolve());
  await expect(first.getByLabel("Draft choices first")).not.toContainText(
    "Applying draft choice",
  );
  await expect(first.getByRole("textbox", { name: "Source first" })).toHaveText(
    "two",
  );
  await expect(first).toContainText("Current source verified.");
  expect((await exportedFirstDraft(page, first)).verification).toMatchObject({
    source: "two",
    evidence: "second pass",
  });
});

test("a conflicting save keeps the failed local source unverified and both drafts recoverable", async ({
  page,
}) => {
  await page.goto("/?course=verdict-save-conflict");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const check = first.getByRole("button", { name: "Check first" });

  await check.click();
  await page.evaluate(
    (verification) =>
      window.demo.complete("first", "check", {
        kind: "success",
        verification,
      }),
    checkEvidence("one", true, "earlier pass"),
  );
  await expect(first.getByLabel("Save status first")).toContainText(
    "Saved in this browser.",
  );
  await page.evaluate(() => window.demo.pauseNextSave());

  await check.click();
  await failCurrentCheck(page);
  await expect
    .poll(() => page.evaluate(() => window.demo.savePaused()))
    .toBe(true);
  const competing = await page.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      return await store.saveDraft({
        courseId: "verdict-save-conflict",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        source: "two",
        expectedRevision: 1,
        verification: {
          passed: true,
          source: "two",
          exerciseRevision: 1,
          checkRevision: 1,
          executionKey: "synthetic-v1",
          evidence: "other tab pass",
        },
      });
    } finally {
      store.close();
    }
  });
  expect(competing.status).toBe("saved");
  await page.evaluate(() => window.demo.releaseSave());
  await expect(first.getByLabel("Save status first")).toContainText(
    "Draft conflict detected",
  );
  await expect(first).not.toContainText("Current source verified.");
  const exported = await exportedFirstDraft(page, first);
  expect(exported.source).toBe("one");
  expect(exported.verification).toBeUndefined();
  expect(exported.alternatives).toEqual(
    expect.arrayContaining([expect.objectContaining({ source: "two" })]),
  );
  const stored = await page.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft("verdict-save-conflict", "first");
    } finally {
      store.close();
    }
  });
  expect(stored.source).toBe("two");
  expect(stored.alternatives).toEqual(
    expect.arrayContaining([expect.objectContaining({ source: "one" })]),
  );
});
