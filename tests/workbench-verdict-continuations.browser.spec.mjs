import { expect, test } from "playwright/test";

const verification = (evidence, passed = true) => ({
  passed,
  source: "one",
  exerciseRevision: 1,
  checkRevision: 1,
  executionKey: "synthetic-v1",
  evidence,
});

async function seedStoredChoices(page, courseId) {
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const outcomes = await page.evaluate(async (courseId) => {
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
            evidence: "initial pass",
          },
        }),
        await store.saveDraft({
          ...base,
          source: "one",
          verification: {
            passed: true,
            source: "one",
            exerciseRevision: 1,
            checkRevision: 1,
            executionKey: "synthetic-v1",
            evidence: "historical pass",
          },
        }),
      ];
    } finally {
      store.close();
    }
  }, courseId);
  expect(outcomes.map(({ status }) => status)).toEqual(["saved", "conflict"]);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  return page.getByRole("group", { name: "first workbench" });
}

async function loadCurrentDraft(page, courseId) {
  return page.evaluate(async (courseId) => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft(courseId, "first");
    } finally {
      store.close();
    }
  }, courseId);
}

test("a newer matching pass survives a stored choice already resolving", async ({
  page,
}) => {
  const courseId = "verdict-resolution-newer-pass";
  const first = await seedStoredChoices(page, courseId);
  const check = first.getByRole("button", { name: "Check first" });

  await page.evaluate(() => window.demo.pauseNextResolve());
  await check.click();
  await first.getByRole("button", { name: "Use stored alternative 1" }).click();
  await expect
    .poll(() => page.evaluate(() => window.demo.resolvePaused()))
    .toBe(true);
  await page.evaluate(
    (evidence) =>
      window.demo.complete("first", "check", {
        kind: "success",
        verification: evidence,
      }),
    verification("newer pass"),
  );
  await expect(first).toContainText("Current source verified.");

  await page.evaluate(() => window.demo.releaseResolve());
  await expect(first.getByLabel("Draft choices first")).not.toContainText(
    "Applying draft choice",
  );
  await expect(first.getByLabel("Save status first")).toContainText(
    "Saved in this browser.",
  );
  expect((await loadCurrentDraft(page, courseId)).verification).toMatchObject({
    passed: true,
    evidence: "newer pass",
  });
});

test("a refreshed stored choice uses a newer pass for the matching identity", async ({
  page,
}) => {
  const courseId = "verdict-refresh-newer-pass";
  const first = await seedStoredChoices(page, courseId);

  await page.evaluate(() => window.demo.failNextResolve());
  await first.getByRole("button", { name: "Use stored alternative 1" }).click();
  await expect(first.getByLabel("Draft choices first")).toContainText(
    "no longer available",
  );

  await page.evaluate(() => window.demo.pauseNextLoad());
  await first.getByRole("button", { name: "Refresh draft choices" }).click();
  await expect
    .poll(() => page.evaluate(() => window.demo.loadPaused()))
    .toBe(true);
  await first.getByRole("button", { name: "Check first" }).click();
  await page.evaluate(
    (evidence) =>
      window.demo.complete("first", "check", {
        kind: "success",
        verification: evidence,
      }),
    verification("pass during refresh"),
  );

  await page.evaluate(() => window.demo.releaseLoad());
  await expect(first.getByLabel("Draft choices first")).not.toContainText(
    "Loading draft choices",
  );
  await first.getByRole("button", { name: "Use stored alternative 1" }).click();
  await expect(first.getByLabel("Draft choices first")).not.toContainText(
    "Applying draft choice",
  );
  await expect(first.getByLabel("Save status first")).toContainText(
    "Saved in this browser.",
  );
  expect((await loadCurrentDraft(page, courseId)).verification).toMatchObject({
    passed: true,
    evidence: "pass during refresh",
  });
});
