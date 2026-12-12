import { test, expect } from "playwright/test";

test("atomic staging retains a concurrent promotion and both versions' evidence", async ({
  page,
}) => {
  const courseId = "stage-concurrent-promotion";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  const outcome = await page.evaluate(async (id) => {
    const store = await window.demo.newStore();
    const base = {
      courseId: id,
      courseRevision: 1,
      blockId: "first",
      exerciseRevision: 1,
    };
    try {
      const seeded = await store.saveDraft({
        ...base,
        source: "retained A",
        expectedRevision: 1,
        verification: {
          passed: true,
          source: "retained A",
          exerciseRevision: 1,
          checkRevision: 1,
          executionKey: "synthetic-v1",
          evidence: "A pass",
        },
      });
      const promotion = store.resolveDraft({
        courseId: id,
        blockId: "first",
        expectedRevision: 0,
        alternativeIndex: 0,
      });
      const staging = store.stageDraftAlternative({
        ...base,
        baseRevision: 0,
        source: "new B",
        verification: {
          passed: true,
          source: "new B",
          exerciseRevision: 1,
          checkRevision: 1,
          executionKey: "synthetic-v1",
          evidence: "B pass",
        },
      });
      const [promoted] = await Promise.all([promotion, staging]);
      return { seeded, promoted, draft: await store.loadDraft(id, "first") };
    } finally {
      store.close();
    }
  }, courseId);

  expect(outcome.seeded.status).toBe("conflict");
  expect(outcome.promoted.status).toBe("saved");
  expect(outcome.draft?.source).toBe("retained A");
  expect(outcome.draft?.verification?.evidence).toBe("A pass");
  expect(outcome.draft?.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "new B",
        expectedRevision: 0,
        verification: expect.objectContaining({ evidence: "B pass" }),
      }),
    ]),
  );
});
