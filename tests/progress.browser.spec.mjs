import { test, expect } from "playwright/test";

test("concurrent same-base saves preserve one current and one competing draft", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const outcome = await page.evaluate(async () => {
    const first = await window.demo.newStore("simultaneous-progress");
    const second = await window.demo.newStore("simultaneous-progress");
    const key = {
      courseId: "sample",
      courseRevision: 1,
      blockId: "first",
      exerciseRevision: 1,
      expectedRevision: 0,
    };
    try {
      const [a, b] = await Promise.all([
        first.saveDraft({ ...key, source: "alpha" }),
        second.saveDraft({ ...key, source: "beta" }),
      ]);
      const stored = await first.loadDraft("sample", "first");
      return { a, b, stored };
    } finally {
      first.close();
      second.close();
    }
  });

  expect([outcome.a.status, outcome.b.status].sort()).toEqual([
    "conflict",
    "saved",
  ]);
  expect(
    [
      outcome.stored.source,
      ...outcome.stored.alternatives.map((draft) => draft.source),
    ].sort(),
  ).toEqual(["alpha", "beta"]);
});

test("stale tab save preserves both drafts in IndexedDB", async ({ page }) => {
  const otherTab = await page.context().newPage();
  await Promise.all([page.goto("/"), otherTab.goto("/")]);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await expect(otherTab.locator("html")).toHaveAttribute("data-ready", "true");

  const seed = {
    courseId: "sample",
    courseRevision: 1,
    blockId: "first",
    exerciseRevision: 1,
  };
  const initial = await page.evaluate(async (record) => {
    const store = await window.demo.newStore();
    const result = await store.saveDraft({
      ...record,
      source: "base",
      expectedRevision: 0,
    });
    store.close();
    return result;
  }, seed);
  const aRead = await page.evaluate(async () => {
    const store = await window.demo.newStore();
    const result = await store.loadDraft("sample", "first");
    store.close();
    return result;
  });
  const bRead = await otherTab.evaluate(async () => {
    const store = await window.demo.newStore();
    const result = await store.loadDraft("sample", "first");
    store.close();
    return result;
  });
  const aSave = await page.evaluate(
    async ({ record, revision }) => {
      const store = await window.demo.newStore();
      const result = await store.saveDraft({
        ...record,
        source: "alpha",
        expectedRevision: revision,
      });
      store.close();
      return result;
    },
    { record: seed, revision: aRead.revision },
  );
  const bSave = await otherTab.evaluate(
    async ({ record, revision }) => {
      const store = await window.demo.newStore();
      const result = await store.saveDraft({
        ...record,
        source: "beta",
        expectedRevision: revision,
      });
      store.close();
      return result;
    },
    { record: seed, revision: bRead.revision },
  );
  const bAgain = await otherTab.evaluate(
    async ({ record, revision }) => {
      const store = await window.demo.newStore();
      const result = await store.saveDraft({
        ...record,
        source: "gamma",
        expectedRevision: revision,
      });
      store.close();
      return result;
    },
    { record: seed, revision: bRead.revision },
  );
  const unrelated = await otherTab.evaluate(async (record) => {
    const store = await window.demo.newStore();
    const result = await store.saveDraft({
      ...record,
      blockId: "second",
      source: "independent",
      expectedRevision: 0,
    });
    store.close();
    return result;
  }, seed);
  const persisted = await page.evaluate(async () => {
    const store = await window.demo.newStore();
    const result = await store.loadDraft("sample", "first");
    store.close();
    return result;
  });

  expect(initial).toMatchObject({ status: "saved", revision: 1 });
  expect(aSave).toMatchObject({ status: "saved", revision: 2 });
  expect(bSave).toMatchObject({ status: "conflict" });
  expect(bAgain).toMatchObject({ status: "conflict" });
  expect(unrelated).toMatchObject({ status: "saved", revision: 1 });
  expect(persisted).toMatchObject({ source: "alpha", revision: 2 });
  expect(persisted.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source: "beta" }),
      expect.objectContaining({ source: "gamma" }),
    ]),
  );
});

test("explicit conflict resolution keeps the unchosen draft recoverable", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  const outcome = await page.evaluate(async () => {
    const store = await window.demo.newStore();
    const key = {
      courseId: "sample",
      courseRevision: 1,
      blockId: "first",
      exerciseRevision: 1,
    };
    await store.saveDraft({ ...key, source: "base", expectedRevision: 0 });
    await store.saveDraft({ ...key, source: "alpha", expectedRevision: 1 });
    await store.saveDraft({ ...key, source: "beta", expectedRevision: 1 });
    const before = await store.loadDraft("sample", "first");
    const choice = before.alternatives.findIndex(
      (item) => item.source === "beta",
    );
    const stale = await store.resolveDraft({
      courseId: "sample",
      blockId: "first",
      expectedRevision: 1,
      alternativeIndex: choice,
    });
    const resolved = await store.resolveDraft({
      courseId: "sample",
      blockId: "first",
      expectedRevision: before.revision,
      alternativeIndex: choice,
    });
    const after = await store.loadDraft("sample", "first");
    store.close();
    return { before, stale, resolved, after };
  });

  expect(outcome.before).toMatchObject({ source: "alpha", revision: 2 });
  expect(outcome.stale).toMatchObject({ status: "conflict" });
  expect(outcome.resolved).toMatchObject({ status: "saved", revision: 3 });
  expect(outcome.after).toMatchObject({ source: "beta", revision: 3 });
  expect(outcome.after.alternatives).toEqual(
    expect.arrayContaining([expect.objectContaining({ source: "alpha" })]),
  );
});

test("resolving verified alternatives retains evidence on both source versions", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const outcome = await page.evaluate(async () => {
    const source = await window.demo.newStore("verified-alternatives-source");
    const target = await window.demo.newStore("verified-alternatives-target");
    const key = {
      courseId: "sample",
      courseRevision: 1,
      blockId: "first",
      exerciseRevision: 1,
    };
    const verification = (name) => ({
      passed: true,
      source: name,
      exerciseRevision: 1,
      checkRevision: 1,
      executionKey: "synthetic-v1",
      evidence: { fixture: name },
    });
    try {
      await source.saveDraft({
        ...key,
        source: "alpha",
        expectedRevision: 0,
        verification: verification("alpha"),
      });
      await source.saveDraft({
        ...key,
        source: "beta",
        expectedRevision: 0,
        verification: verification("beta"),
      });
      const conflicted = await source.loadDraft("sample", "first");
      const choice = conflicted.alternatives.findIndex(
        (item) => item.source === "beta",
      );
      const resolved = await source.resolveDraft({
        courseId: "sample",
        blockId: "first",
        expectedRevision: conflicted.revision,
        alternativeIndex: choice,
      });
      const after = await source.loadDraft("sample", "first");
      const raw = await source.exportCourseBackup("sample", 1);
      const preview = await target.previewCourseImport(raw, {
        courseId: "sample",
        courseRevision: 1,
        knownBlockIds: ["first"],
      });
      const applied =
        preview.status === "ready"
          ? await target.applyCourseImport(preview)
          : null;
      const reexported = await target.exportCourseBackup("sample", 1);
      return { conflicted, resolved, after, applied, raw, reexported };
    } finally {
      source.close();
      target.close();
    }
  });

  expect(outcome.conflicted.verification.evidence).toEqual({
    fixture: "alpha",
  });
  expect(outcome.conflicted.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "beta",
        verification: expect.objectContaining({
          evidence: { fixture: "beta" },
        }),
      }),
    ]),
  );
  expect(outcome.resolved.status).toBe("saved");
  expect(outcome.after.verification.evidence).toEqual({ fixture: "beta" });
  expect(outcome.after.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "alpha",
        verification: expect.objectContaining({
          evidence: { fixture: "alpha" },
        }),
      }),
    ]),
  );
  expect(outcome.applied.status).toBe("applied");
  expect(JSON.parse(outcome.reexported)).toEqual(JSON.parse(outcome.raw));
});

test("same-source alternatives with different verification remain distinct", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const alternatives = await page.evaluate(async () => {
    const store = await window.demo.newStore("distinct-evidence-progress");
    const key = {
      courseId: "sample",
      courseRevision: 1,
      blockId: "first",
      exerciseRevision: 1,
    };
    try {
      await store.saveDraft({ ...key, source: "alpha", expectedRevision: 0 });
      for (const checkRevision of [1, 2]) {
        await store.saveDraft({
          ...key,
          source: "beta",
          expectedRevision: 0,
          verification: {
            passed: true,
            source: "beta",
            exerciseRevision: 1,
            checkRevision,
            executionKey: `synthetic-${checkRevision}`,
            evidence: { fixture: checkRevision },
          },
        });
      }
      return (await store.loadDraft("sample", "first")).alternatives;
    } finally {
      store.close();
    }
  });
  expect(alternatives).toHaveLength(2);
  expect(
    alternatives.map((item) => item.verification.evidence.fixture),
  ).toEqual([1, 2]);
});
