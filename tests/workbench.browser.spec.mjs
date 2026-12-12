import { test, expect } from "playwright/test";
import { readFile } from "node:fs/promises";

const editorText = (editor) =>
  editor.evaluate((element) =>
    element instanceof HTMLTextAreaElement
      ? element.value
      : element.textContent,
  );

test("independent editors keep reversed runtime results with their submitted source", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  const first = page.getByRole("group", { name: "first workbench" });
  const second = page.getByRole("group", { name: "second workbench" });
  await first.getByRole("textbox", { name: "Source first" }).fill("alpha");
  await second.getByRole("textbox", { name: "Source second" }).fill("beta");
  await first.getByRole("button", { name: "Run first" }).click();
  await second.getByRole("button", { name: "Run second" }).click();

  await expect
    .poll(() => page.evaluate(() => window.demo.pending()))
    .toEqual([
      { blockId: "first", action: "run", source: "alpha" },
      { blockId: "second", action: "run", source: "beta" },
    ]);
  await page.evaluate(() =>
    window.demo.complete("second", "run", {
      kind: "success",
      stdout: "result beta\n",
      details: "compiler beta",
    }),
  );
  await expect(second).toContainText("result beta");
  await expect(first).not.toContainText("result beta");
  await page.evaluate(() =>
    window.demo.complete("first", "run", {
      kind: "success",
      stdout: "result alpha\n",
      details: "compiler alpha",
    }),
  );
  await expect(first).toContainText("result alpha");
  await expect(second).not.toContainText("result alpha");
  await expect
    .poll(() =>
      editorText(first.getByRole("textbox", { name: "Source first" })),
    )
    .toBe("alpha");
  await expect
    .poll(() =>
      editorText(second.getByRole("textbox", { name: "Source second" })),
    )
    .toBe("beta");
});

test("late format cannot replace edits made after submission", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await editor.fill("old");
  const format = first.getByRole("button", { name: "Format first" });
  await expect(format).toBeVisible();
  await format.click();
  await expect
    .poll(() => page.evaluate(() => window.demo.pending()))
    .toContainEqual({ blockId: "first", action: "format", source: "old" });
  await editor.fill("new");
  await page.evaluate(() =>
    window.demo.complete("first", "format", {
      kind: "success",
      source: "formatted old",
    }),
  );
  await expect.poll(() => editorText(editor)).toBe("new");
});

test("Check binds verification to submitted source after a later edit", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await editor.fill("old");
  const check = first.getByRole("button", { name: "Check first" });
  await expect(check).toBeVisible();
  await check.click();
  await expect
    .poll(() => page.evaluate(() => window.demo.pending()))
    .toContainEqual({ blockId: "first", action: "check", source: "old" });
  await editor.fill("new");
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      stdout: "checked old",
      verification: {
        passed: true,
        source: "old",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "synthetic-pass",
      },
    }),
  );
  await expect(first).toContainText("checked old");
  await expect(first).toContainText(/earlier submission/i);
  await expect(first).not.toContainText(/current source verified/i);
  await expect.poll(() => editorText(editor)).toBe("new");
});

test("Check needs matching explicit evidence and edits invalidate completion", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await editor.fill("typed");
  const check = first.getByRole("button", { name: "Check first" });
  await expect(check).toBeVisible();

  await check.click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", { kind: "success", stdout: "ran" }),
  );
  await expect(first).not.toContainText(/current source verified/i);

  await check.click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      stdout: "mismatch",
      verification: {
        passed: true,
        source: "different",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "synthetic-pass",
      },
    }),
  );
  await expect(first).not.toContainText(/current source verified/i);

  await check.click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      stdout: "passed",
      verification: {
        passed: true,
        source: "typed",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "synthetic-pass",
      },
    }),
  );
  await expect(first).toContainText(/current source verified/i);
  await editor.fill("changed");
  await expect(first).not.toContainText(/current source verified/i);
});

test("late Run for an older source cannot replace the newer result", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  const run = first.getByRole("button", { name: "Run first" });
  await editor.fill("old");
  await run.click();
  await editor.fill("new");
  await run.click();
  await expect
    .poll(() => page.evaluate(() => window.demo.pending()))
    .toEqual([
      { blockId: "first", action: "run", source: "old" },
      { blockId: "first", action: "run", source: "new" },
    ]);
  await page.evaluate(() =>
    window.demo.completeSource("first", "run", "new", {
      kind: "success",
      stdout: "result new",
    }),
  );
  await expect(first).toContainText("result new");
  await page.evaluate(() =>
    window.demo.completeSource("first", "run", "old", {
      kind: "success",
      stdout: "result old",
    }),
  );
  await expect(first).toContainText("result new");
  await expect(first).not.toContainText("result old");
});

test("disposed block ignores a late Run without changing its sibling", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const second = page.getByRole("group", { name: "second workbench" });
  await first.getByRole("button", { name: "Run first" }).click();
  await page.evaluate(() => window.demo.dispose("first"));
  await page.evaluate(() =>
    window.demo.complete("first", "run", {
      kind: "success",
      stdout: "late first",
    }),
  );
  await expect(first).toHaveCount(0);
  await expect(second).toBeVisible();
  await expect(second).not.toContainText("late first");
});

test("Stop cancels local Run waiting and ignores its late response", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  await first.getByRole("button", { name: "Run first" }).click();
  const stop = first.getByRole("button", { name: "Stop first" });
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(first).toContainText(/cancelled/i);
  await page.evaluate(() =>
    window.demo.complete("first", "run", {
      kind: "success",
      stdout: "late output",
    }),
  );
  await expect(first).not.toContainText("late output");
  await expect(first).not.toContainText(/current source verified/i);
});

test("user Stop calls the optional runtime hook but disposal does not", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const second = page.getByRole("group", { name: "second workbench" });

  await first.getByRole("button", { name: "Run first" }).click();
  await first.getByRole("button", { name: "Stop first" }).click();
  await expect
    .poll(() => page.evaluate(() => window.demo.cancellationCalls()))
    .toEqual(["first"]);

  await second.getByRole("button", { name: "Run second" }).click();
  await page.evaluate(() => window.demo.dispose("second"));
  await expect(second).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.demo.cancellationCalls()))
    .toEqual(["first"]);
});

test("Stop keeps local cancellation when the runtime has no hook", async ({
  page,
}) => {
  await page.goto("/?nocancel");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  await first.getByRole("button", { name: "Run first" }).click();
  await first.getByRole("button", { name: "Stop first" }).click();
  await expect(first).toContainText(/cancelled/i);
  await expect
    .poll(() => page.evaluate(() => window.demo.cancellationCalls()))
    .toEqual([]);
  await page.evaluate(() =>
    window.demo.complete("first", "run", {
      kind: "success",
      stdout: "late local output",
    }),
  );
  await expect(first).not.toContainText("late local output");
});

test("Stop reports a throwing runtime hook and still ignores late results", async ({
  page,
}) => {
  await page.goto("/?throwcancel");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  await first.getByRole("button", { name: "Run first" }).click();
  await first.getByRole("button", { name: "Stop first" }).click();
  await expect(first).toContainText(/cancelled/i);
  await expect(first).toContainText(/runtime cancellation failed/i);
  await expect
    .poll(() => page.evaluate(() => window.demo.cancellationCalls()))
    .toEqual(["first"]);
  await page.evaluate(() =>
    window.demo.complete("first", "run", {
      kind: "success",
      stdout: "late output after failed cancel",
    }),
  );
  await expect(first).not.toContainText("late output after failed cancel");
});

test("Stop prevents a late Check pass from verifying current source", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  await first.getByRole("button", { name: "Check first" }).click();
  const stop = first.getByRole("button", { name: "Stop first" });
  await expect(stop).toBeVisible();
  await stop.click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      verification: {
        passed: true,
        source: "one",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "synthetic-pass",
      },
    }),
  );
  await expect(first).toContainText(/cancelled/i);
  await expect(first).not.toContainText(/current source verified/i);
});

test("Stop prevents a late Format from replacing source", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await editor.fill("before format");
  await first.getByRole("button", { name: "Format first" }).click();
  const stop = first.getByRole("button", { name: "Stop first" });
  await expect(stop).toBeVisible();
  await stop.click();
  await page.evaluate(() =>
    window.demo.complete("first", "format", {
      kind: "success",
      source: "after format",
    }),
  );
  await expect.poll(() => editorText(editor)).toBe("before format");
  await expect(first).toContainText(/cancelled/i);
});

test("draft and verification survive reload without crossing courses", async ({
  page,
}) => {
  await page.goto("/?course=sample");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await editor.fill("my work");
  await first.getByRole("button", { name: "Check first" }).click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      stdout: "passed",
      verification: {
        passed: true,
        source: "my work",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "synthetic-pass",
      },
    }),
  );
  await expect(first).toContainText(/current source verified/i);
  await expect(first).toContainText(/saved in this browser/i);

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const restored = page.getByRole("group", { name: "first workbench" });
  await expect
    .poll(() =>
      editorText(restored.getByRole("textbox", { name: "Source first" })),
    )
    .toBe("my work");
  await expect(restored).toContainText(/current source verified/i);

  await page.goto("/?course=other");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const other = page.getByRole("group", { name: "first workbench" });
  await expect
    .poll(() =>
      editorText(other.getByRole("textbox", { name: "Source first" })),
    )
    .toBe("one");
  await expect(other).not.toContainText(/current source verified/i);
});

test("source draft alone survives reload in the same course", async ({
  page,
}) => {
  await page.goto("/?course=sample");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  await first
    .getByRole("textbox", { name: "Source first" })
    .fill("unsolved draft");
  await expect(first).toContainText(/saved in this browser/i);

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const restored = page.getByRole("group", { name: "first workbench" });
  await expect
    .poll(() =>
      editorText(restored.getByRole("textbox", { name: "Source first" })),
    )
    .toBe("unsolved draft");
});

test("older course draft remains recoverable without current verification", async ({
  page,
}) => {
  await page.goto("/?course=shared&revision=1");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  await first
    .getByRole("textbox", { name: "Source first" })
    .fill("earlier work");
  await first.getByRole("button", { name: "Check first" }).click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      verification: {
        passed: true,
        source: "earlier work",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: { fixture: "old revision" },
      },
    }),
  );
  await expect(first).toContainText(/current source verified/i);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const store = await window.demo.newStore();
        try {
          const draft = await store.loadDraft("shared", "first");
          return draft?.verification?.evidence?.fixture;
        } finally {
          store.close();
        }
      }),
    )
    .toBe("old revision");

  await page.goto("/?course=shared&revision=2");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const restored = page.getByRole("group", { name: "first workbench" });
  await expect
    .poll(() =>
      editorText(restored.getByRole("textbox", { name: "Source first" })),
    )
    .toBe("earlier work");
  await expect(restored).not.toContainText(/current source verified/i);
});

test("imported older-course evidence remains historical in the current workbench", async ({
  page,
}) => {
  await page.goto("/?course=shared&revision=2");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const outcome = await page.evaluate(async () => {
    const source = await window.demo.newStore("older-evidence-source");
    const target = await window.demo.newStore();
    try {
      await source.saveDraft({
        courseId: "shared",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        source: "imported earlier work",
        expectedRevision: 0,
        verification: {
          passed: true,
          source: "imported earlier work",
          exerciseRevision: 1,
          checkRevision: 1,
          executionKey: "synthetic-v1",
          evidence: { fixture: "imported" },
        },
      });
      const raw = await source.exportCourseBackup("shared", 2);
      const preview = await target.previewCourseImport(raw, {
        courseId: "shared",
        courseRevision: 2,
        knownBlockIds: ["first", "second"],
      });
      if (preview.status !== "ready") return { preview };
      return { preview, applied: await target.applyCourseImport(preview) };
    } finally {
      source.close();
      target.close();
    }
  });
  expect(outcome.preview.status).toBe("ready");
  expect(outcome.applied).toMatchObject({ status: "applied" });

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  await expect
    .poll(() =>
      editorText(first.getByRole("textbox", { name: "Source first" })),
    )
    .toBe("imported earlier work");
  await expect(first).not.toContainText(/current source verified/i);
});

test("late draft load cannot replace a newer mount in the same element", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const outcome = await page.evaluate(() =>
    window.demo.replacementWhileLoading(),
  );
  expect(outcome).toMatchObject({
    loadStarted: true,
    oldSettledBeforeRelease: false,
    groupLabel: "replacement workbench",
    editorText: "new",
  });
});

test("IndexedDB open failure keeps editing and a versioned backup available", async ({
  page,
}) => {
  await page.goto("/?storage=failopen");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  expect(await page.evaluate(() => window.demo.openFailed)).toBe(true);
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await editor.fill("work without storage");
  await expect(first).toContainText(/saving unavailable/i);
  const exportButton = first.getByRole("button", {
    name: "Export backup for first",
  });
  await expect(exportButton).toBeVisible();
  await expect(first).toContainText(/current-draft recovery/i);
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 3000 }),
    exportButton.click(),
  ]);
  const backup = JSON.parse(await readFile(await download.path(), "utf8"));
  expect(backup).toMatchObject({
    schemaVersion: 2,
    courseId: "sample",
    courseRevision: 1,
  });
  expect(backup.drafts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        blockId: "first",
        source: "work without storage",
      }),
    ]),
  );
  await expect.poll(() => editorText(editor)).toBe("work without storage");
});

test("IndexedDB write failure keeps unsaved edits and backup available", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await page.evaluate(() => window.demo.failNextIndexedDBPut());
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await editor.fill("unsaved after quota");
  await expect(first).toContainText(/saving unavailable/i);
  await expect(first).not.toContainText(/saved in this browser/i);
  const exportButton = first.getByRole("button", {
    name: "Export backup for first",
  });
  await expect(exportButton).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 3000 }),
    exportButton.click(),
  ]);
  const backup = JSON.parse(await readFile(await download.path(), "utf8"));
  expect(backup.drafts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        blockId: "first",
        source: "unsaved after quota",
      }),
    ]),
  );
  await expect.poll(() => editorText(editor)).toBe("unsaved after quota");
});

test("course download keeps unsaved source, stored alternatives, and unknown block IDs", async ({
  page,
}) => {
  await page.goto("/?course=shared");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const seeded = await page.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      const first = await store.saveDraft({
        courseId: "shared",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        source: "stored primary",
        expectedRevision: 0,
        verification: {
          passed: true,
          source: "stored primary",
          exerciseRevision: 1,
          checkRevision: 1,
          executionKey: "synthetic-v1",
          evidence: { fixture: "stored-pass" },
        },
      });
      const competing = await store.saveDraft({
        courseId: "shared",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        source: "stored alternative",
        expectedRevision: 0,
      });
      const unknown = await store.saveDraft({
        courseId: "shared",
        courseRevision: 1,
        blockId: "future-block",
        exerciseRevision: 1,
        source: "unknown retained",
        expectedRevision: 0,
      });
      return [first.status, competing.status, unknown.status];
    } finally {
      store.close();
    }
  });
  expect(seeded).toEqual(["saved", "conflict", "saved"]);

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  await page.evaluate(() => window.demo.pauseNextSave());
  await first
    .getByRole("textbox", { name: "Source first" })
    .fill("live unsaved");
  await expect
    .poll(() => page.evaluate(() => window.demo.savePaused()))
    .toBe(true);
  await first.getByRole("button", { name: "Check first" }).click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      verification: {
        passed: true,
        source: "live unsaved",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: { fixture: "live-pass" },
      },
    }),
  );
  await expect(first).toContainText(/current source verified/i);
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 3000 }),
    first.getByRole("button", { name: "Export backup for first" }).click(),
  ]);
  const backup = JSON.parse(await readFile(await download.path(), "utf8"));
  await page.evaluate(() => window.demo.releaseSave());
  const firstDraft = backup.drafts.find((draft) => draft.blockId === "first");
  const allFirstSources = [
    firstDraft.source,
    ...firstDraft.alternatives.map((alternative) => alternative.source),
  ];
  expect(allFirstSources).toEqual(
    expect.arrayContaining([
      "stored primary",
      "stored alternative",
      "live unsaved",
    ]),
  );
  expect(firstDraft.verification.evidence).toEqual({ fixture: "live-pass" });
  expect(firstDraft.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "stored primary",
        verification: expect.objectContaining({
          evidence: { fixture: "stored-pass" },
        }),
      }),
    ]),
  );
  expect(backup.drafts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        blockId: "future-block",
        source: "unknown retained",
      }),
    ]),
  );
});

test("write failure recovery retains known competing and current sources", async ({
  page,
}) => {
  await page.goto("/?course=shared");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await page.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      const key = {
        courseId: "shared",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
      };
      await store.saveDraft({ ...key, source: "saved A", expectedRevision: 0 });
      await store.saveDraft({
        ...key,
        source: "competing B",
        expectedRevision: 0,
      });
    } finally {
      store.close();
    }
  });
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  await page.evaluate(() => window.demo.failNextIndexedDBPut());
  await first.getByRole("textbox", { name: "Source first" }).fill("current C");
  await expect(first).toContainText(/saving unavailable/i);
  await expect(first).toContainText(/current-draft recovery/i);
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 3000 }),
    first.getByRole("button", { name: "Export backup for first" }).click(),
  ]);
  const backup = JSON.parse(await readFile(await download.path(), "utf8"));
  const draft = backup.drafts.find((item) => item.blockId === "first");
  expect([
    draft.source,
    ...draft.alternatives.map((item) => item.source),
  ]).toEqual(expect.arrayContaining(["saved A", "competing B", "current C"]));
});

test("no-edit course export keeps older draft metadata and historical evidence", async ({
  page,
}) => {
  await page.goto("/?course=shared&revision=2");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await page.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      await store.saveDraft({
        courseId: "shared",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        source: "earlier release work",
        expectedRevision: 0,
        verification: {
          passed: true,
          source: "earlier release work",
          exerciseRevision: 1,
          checkRevision: 1,
          executionKey: "synthetic-v1",
          evidence: { fixture: "historical" },
        },
      });
    } finally {
      store.close();
    }
  });
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  await expect
    .poll(() =>
      editorText(first.getByRole("textbox", { name: "Source first" })),
    )
    .toBe("earlier release work");
  await expect(first).not.toContainText(/current source verified/i);
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 3000 }),
    first.getByRole("button", { name: "Export backup for first" }).click(),
  ]);
  const backup = JSON.parse(await readFile(await download.path(), "utf8"));
  expect(backup.courseRevision).toBe(2);
  expect(backup.drafts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        blockId: "first",
        courseRevision: 1,
        source: "earlier release work",
        verification: expect.objectContaining({
          evidence: { fixture: "historical" },
        }),
      }),
    ]),
  );
});

test("choosing historical verified work keeps its release and pass in full and recovery exports", async ({
  page,
}) => {
  await page.goto("/?course=shared&revision=2");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await page.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      await store.saveDraft({
        courseId: "shared",
        courseRevision: 2,
        blockId: "first",
        exerciseRevision: 1,
        source: "current A",
        expectedRevision: 0,
      });
      await store.saveDraft({
        courseId: "shared",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        source: "historical B",
        expectedRevision: 0,
        verification: {
          passed: true,
          source: "historical B",
          exerciseRevision: 1,
          checkRevision: 1,
          executionKey: "synthetic-v1",
          evidence: { fixture: "historical pass" },
        },
      });
    } finally {
      store.close();
    }
  });
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await first.getByRole("button", { name: "Use stored alternative 1" }).click();
  await expect.poll(() => editorText(editor)).toBe("historical B");
  await expect(first).not.toContainText("Current source verified.");

  const downloadDraft = async () => {
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 3000 }),
      first.getByRole("button", { name: "Export backup for first" }).click(),
    ]);
    const backup = JSON.parse(await readFile(await download.path(), "utf8"));
    return backup.drafts.find((draft) => draft.blockId === "first");
  };
  const full = await downloadDraft();
  expect(full).toMatchObject({
    source: "historical B",
    courseRevision: 1,
    verification: { evidence: { fixture: "historical pass" } },
  });
  expect(full.alternatives).toEqual(
    expect.arrayContaining([expect.objectContaining({ source: "current A" })]),
  );
  expect(
    full.alternatives.map((alternative) => alternative.source),
  ).not.toContain("historical B");

  await page.evaluate(() => window.demo.failNextExport());
  const recovery = await downloadDraft();
  await expect(first).toContainText(/current-draft recovery downloaded/i);
  expect(recovery).toMatchObject({
    source: "historical B",
    courseRevision: 1,
    verification: { evidence: { fixture: "historical pass" } },
  });
  expect(recovery.alternatives).toEqual(
    expect.arrayContaining([expect.objectContaining({ source: "current A" })]),
  );

  await page.evaluate(() => window.demo.pauseNextSave());
  await editor.fill("learner edit C");
  await expect
    .poll(() => page.evaluate(() => window.demo.savePaused()))
    .toBe(true);
  const edited = await downloadDraft();
  expect(edited).toMatchObject({
    source: "learner edit C",
    courseRevision: 2,
  });
  expect(edited.verification).toBeUndefined();
  expect(edited.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "historical B",
        courseRevision: 1,
        verification: expect.objectContaining({
          evidence: { fixture: "historical pass" },
        }),
      }),
    ]),
  );
  await page.evaluate(() => window.demo.releaseSave());
});

test("same-source choice preserves its evidence until Format changes the source", async ({
  page,
}) => {
  await page.goto("/?course=shared");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await page.evaluate(async () => {
    const store = await window.demo.newStore();
    const verification = (fixture) => ({
      passed: true,
      source: "same A",
      exerciseRevision: 1,
      checkRevision: 1,
      executionKey: "synthetic-v1",
      evidence: { fixture },
    });
    try {
      await store.saveDraft({
        courseId: "shared",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        source: "same A",
        expectedRevision: 0,
        verification: verification("first pass"),
      });
      await store.saveDraft({
        courseId: "shared",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        source: "same A",
        expectedRevision: 0,
        verification: verification("second pass"),
      });
    } finally {
      store.close();
    }
  });
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await first.getByRole("button", { name: "Use stored alternative 1" }).click();
  await expect(first).toContainText("Current source verified.");

  const downloadDraft = async () => {
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 3000 }),
      first.getByRole("button", { name: "Export backup for first" }).click(),
    ]);
    const backup = JSON.parse(await readFile(await download.path(), "utf8"));
    return backup.drafts.find((draft) => draft.blockId === "first");
  };
  const selected = await downloadDraft();
  expect(selected).toMatchObject({
    source: "same A",
    courseRevision: 1,
    verification: { evidence: { fixture: "second pass" } },
  });
  expect(selected.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "same A",
        verification: expect.objectContaining({
          evidence: { fixture: "first pass" },
        }),
      }),
    ]),
  );
  expect(selected.alternatives).toHaveLength(1);

  await page.evaluate(() => window.demo.pauseNextSave());
  await first.getByRole("button", { name: "Format first" }).click();
  await expect
    .poll(() => page.evaluate(() => window.demo.pending()))
    .toContainEqual({ blockId: "first", action: "format", source: "same A" });
  await page.evaluate(() =>
    window.demo.complete("first", "format", {
      kind: "success",
      source: "formatted A",
    }),
  );
  await expect.poll(() => editorText(editor)).toBe("formatted A");
  await expect
    .poll(() => page.evaluate(() => window.demo.savePaused()))
    .toBe(true);
  const formatted = await downloadDraft();
  expect(formatted.source).toBe("formatted A");
  expect(formatted.verification).toBeUndefined();
  expect(formatted.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "same A",
        verification: expect.objectContaining({
          evidence: { fixture: "second pass" },
        }),
      }),
    ]),
  );
  await page.evaluate(() => window.demo.releaseSave());
});

test("custom editor replacements without callbacks preserve stored evidence and Format invalidation", async ({
  page,
}) => {
  await page.goto("/?course=shared&revision=2&editor=silent-replacement");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await page.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      const key = {
        courseId: "shared",
        blockId: "first",
        exerciseRevision: 1,
      };
      await store.saveDraft({
        ...key,
        courseRevision: 2,
        source: "current A",
        expectedRevision: 0,
      });
      await store.saveDraft({
        ...key,
        courseRevision: 1,
        source: "historical B",
        expectedRevision: 0,
        verification: {
          passed: true,
          source: "historical B",
          exerciseRevision: 1,
          checkRevision: 1,
          executionKey: "synthetic-v1",
          evidence: { fixture: "historical pass" },
        },
      });
    } finally {
      store.close();
    }
  });
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await first.getByRole("button", { name: "Use stored alternative 1" }).click();
  await expect.poll(() => editorText(editor)).toBe("historical B");

  const downloadDraft = async () => {
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 3000 }),
      first.getByRole("button", { name: "Export backup for first" }).click(),
    ]);
    const backup = JSON.parse(await readFile(await download.path(), "utf8"));
    return backup.drafts.find((draft) => draft.blockId === "first");
  };
  const selected = await downloadDraft();
  expect(selected).toMatchObject({
    source: "historical B",
    courseRevision: 1,
    verification: { evidence: { fixture: "historical pass" } },
  });

  await page.evaluate(() => window.demo.pauseNextSave());
  await first.getByRole("button", { name: "Format first" }).click();
  await expect
    .poll(() => page.evaluate(() => window.demo.pending()))
    .toContainEqual({
      blockId: "first",
      action: "format",
      source: "historical B",
    });
  await page.evaluate(() =>
    window.demo.complete("first", "format", {
      kind: "success",
      source: "formatted B",
    }),
  );
  await expect.poll(() => editorText(editor)).toBe("formatted B");
  await expect
    .poll(() => page.evaluate(() => window.demo.savePaused()))
    .toBe(true);

  const formatted = await downloadDraft();
  expect(formatted).toMatchObject({ source: "formatted B", courseRevision: 2 });
  expect(formatted.verification).toBeUndefined();
  expect(formatted.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "historical B",
        verification: expect.objectContaining({
          evidence: { fixture: "historical pass" },
        }),
      }),
    ]),
  );

  await page.evaluate(() => window.demo.failNextExport());
  const recovery = await downloadDraft();
  await expect(first).toContainText(/current-draft recovery downloaded/i);
  expect(recovery).toMatchObject({
    source: "formatted B",
    courseRevision: 2,
  });
  expect(recovery.verification).toBeUndefined();
  expect(recovery.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "historical B",
        verification: expect.objectContaining({
          evidence: { fixture: "historical pass" },
        }),
      }),
    ]),
  );
  await page.evaluate(() => window.demo.releaseSave());
});

test("rechecked unchanged source exports new revision pass and older evidence", async ({
  page,
}) => {
  await page.goto("/?course=shared&revision=2");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const verification = {
    passed: true,
    source: "unchanged work",
    exerciseRevision: 1,
    checkRevision: 1,
    executionKey: "synthetic-v1",
    evidence: { fixture: "same-pass" },
  };
  await page.evaluate(async (evidence) => {
    const store = await window.demo.newStore();
    try {
      await store.saveDraft({
        courseId: "shared",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        source: "unchanged work",
        expectedRevision: 0,
        verification: evidence,
      });
    } finally {
      store.close();
    }
  }, verification);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  await expect
    .poll(() =>
      editorText(first.getByRole("textbox", { name: "Source first" })),
    )
    .toBe("unchanged work");
  await expect(first).not.toContainText(/current source verified/i);
  await page.evaluate(() => window.demo.pauseNextSave());
  await first.getByRole("button", { name: "Check first" }).click();
  await page.evaluate(
    (evidence) =>
      window.demo.complete("first", "check", {
        kind: "success",
        verification: evidence,
      }),
    verification,
  );
  await expect(first).toContainText(/current source verified/i);
  await expect
    .poll(() => page.evaluate(() => window.demo.savePaused()))
    .toBe(true);
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 3000 }),
    first.getByRole("button", { name: "Export backup for first" }).click(),
  ]);
  const backup = JSON.parse(await readFile(await download.path(), "utf8"));
  await page.evaluate(() => window.demo.releaseSave());
  const draft = backup.drafts.find((item) => item.blockId === "first");
  expect(draft).toMatchObject({
    courseRevision: 2,
    source: "unchanged work",
    verification: { evidence: { fixture: "same-pass" } },
  });
  expect(draft.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        courseRevision: 1,
        source: "unchanged work",
        verification: expect.objectContaining({
          evidence: { fixture: "same-pass" },
        }),
      }),
    ]),
  );
});

test("edit and revert export stays unverified through backup import", async ({
  page,
}) => {
  await page.goto("/?course=shared");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await page.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      await store.saveDraft({
        courseId: "shared",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        source: "verified A",
        expectedRevision: 0,
        verification: {
          passed: true,
          source: "verified A",
          exerciseRevision: 1,
          checkRevision: 1,
          executionKey: "synthetic-v1",
          evidence: { fixture: "original pass" },
        },
      });
    } finally {
      store.close();
    }
  });
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await expect(first).toContainText("Current source verified.");
  await page.evaluate(() => window.demo.pauseNextSave());
  await editor.fill("temporary B");
  await expect
    .poll(() => page.evaluate(() => window.demo.savePaused()))
    .toBe(true);
  await editor.fill("verified A");
  await expect(first).toContainText(
    "Earlier submission was verified; current edits are unverified.",
  );

  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 3000 }),
    first.getByRole("button", { name: "Export backup for first" }).click(),
  ]);
  const raw = await readFile(await download.path(), "utf8");
  const exported = JSON.parse(raw);
  const draft = exported.drafts.find((item) => item.blockId === "first");
  expect(draft.source).toBe("verified A");
  expect(draft.verification).toBeUndefined();
  expect(draft.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "verified A",
        verification: expect.objectContaining({
          evidence: { fixture: "original pass" },
        }),
      }),
    ]),
  );

  const restored = await page.evaluate(async (backup) => {
    const store = await window.demo.newStore("edit-revert-import");
    try {
      const preview = await store.previewCourseImport(backup, {
        courseId: "shared",
        courseRevision: 1,
        knownBlockIds: ["first"],
      });
      if (preview.status !== "ready") return { preview };
      const applied = await store.applyCourseImport(preview);
      return {
        preview: preview.status,
        applied,
        draft: await store.loadDraft("shared", "first"),
      };
    } finally {
      store.close();
    }
  }, raw);
  expect(restored.preview).toBe("ready");
  expect(restored.applied).toMatchObject({ status: "applied" });
  expect(restored.draft.verification).toBeUndefined();
  expect(restored.draft.alternatives).toEqual(
    expect.arrayContaining([expect.objectContaining({ source: "verified A" })]),
  );
  await page.evaluate(() => window.demo.releaseSave());
});

test("visible two-tab conflict can keep local draft without discarding saved alternative", async ({
  page,
  context,
}) => {
  await page.goto("/?course=shared");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const otherPage = await context.newPage();
  await otherPage.goto("/?course=shared");
  await expect(otherPage.locator("html")).toHaveAttribute("data-ready", "true");

  const first = page.getByRole("group", { name: "first workbench" });
  const second = otherPage.getByRole("group", { name: "first workbench" });
  await first.getByRole("textbox", { name: "Source first" }).fill("from tab A");
  await expect(first).toContainText(/saved in this browser/i);
  const localEditor = second.getByRole("textbox", { name: "Source first" });
  await localEditor.fill("from tab B");
  await expect(second).toContainText(/draft conflict/i);
  await expect.poll(() => editorText(localEditor)).toBe("from tab B");

  const keepLocal = second.getByRole("button", { name: "Keep my draft" });
  await expect(keepLocal).toBeVisible();
  await keepLocal.click();
  await expect(second).toContainText(/saved in this browser/i);
  const stored = await otherPage.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft("shared", "first");
    } finally {
      store.close();
    }
  });
  expect(stored.source).toBe("from tab B");
  expect(stored.alternatives).toEqual(
    expect.arrayContaining([expect.objectContaining({ source: "from tab A" })]),
  );

  await otherPage.reload();
  await expect(otherPage.locator("html")).toHaveAttribute("data-ready", "true");
  const reopened = otherPage.getByRole("group", { name: "first workbench" });
  const reopenedEditor = reopened.getByRole("textbox", {
    name: "Source first",
  });
  await expect.poll(() => editorText(reopenedEditor)).toBe("from tab B");
  await expect(
    reopened.getByRole("button", { name: "Use stored alternative 1" }),
  ).toBeVisible();
  await reopenedEditor.fill("continued from tab B");
  await expect(reopened).toContainText(/saved in this browser/i);
  await expect(reopened).not.toContainText(/saving is paused/i);
  const continued = await otherPage.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft("shared", "first");
    } finally {
      store.close();
    }
  });
  expect(continued.source).toBe("continued from tab B");
  expect(continued.alternatives).toEqual(
    expect.arrayContaining([expect.objectContaining({ source: "from tab A" })]),
  );

  await reopened
    .getByRole("button", { name: "Use stored alternative 1" })
    .click();
  await expect.poll(() => editorText(reopenedEditor)).toBe("from tab A");
  const recovered = await otherPage.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft("shared", "first");
    } finally {
      store.close();
    }
  });
  expect(recovered.source).toBe("from tab A");
  expect(recovered.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source: "continued from tab B" }),
    ]),
  );
});

test("active conflict can choose saved draft while retaining local version", async ({
  page,
  context,
}) => {
  await page.goto("/?course=shared");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const otherPage = await context.newPage();
  await otherPage.goto("/?course=shared");
  await expect(otherPage.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const second = otherPage.getByRole("group", { name: "first workbench" });
  await first.getByRole("textbox", { name: "Source first" }).fill("saved A");
  await expect(first).toContainText(/saved in this browser/i);
  const editor = second.getByRole("textbox", { name: "Source first" });
  await editor.fill("local B");
  await expect(second).toContainText(/draft conflict/i);
  const chooseSaved = second.getByRole("button", {
    name: "Use saved draft",
  });
  await expect(chooseSaved).toBeVisible();
  await chooseSaved.click();
  await expect.poll(() => editorText(editor)).toBe("saved A");
  await expect(second).toContainText(/saved in this browser/i);
  const stored = await otherPage.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft("shared", "first");
    } finally {
      store.close();
    }
  });
  expect(stored.source).toBe("saved A");
  expect(stored.alternatives).toEqual(
    expect.arrayContaining([expect.objectContaining({ source: "local B" })]),
  );
});

test("newer edit during a stale save can become current without losing either earlier draft", async ({
  page,
  context,
}) => {
  await page.goto("/?course=shared");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const otherPage = await context.newPage();
  await otherPage.goto("/?course=shared");
  await expect(otherPage.locator("html")).toHaveAttribute("data-ready", "true");

  const savedGroup = page.getByRole("group", { name: "first workbench" });
  const localGroup = otherPage.getByRole("group", {
    name: "first workbench",
  });
  const localEditor = localGroup.getByRole("textbox", {
    name: "Source first",
  });
  await otherPage.evaluate(() => window.demo.pauseNextSave());
  await localEditor.fill("submitted B");
  await expect
    .poll(() => otherPage.evaluate(() => window.demo.savePaused()))
    .toBe(true);
  await savedGroup
    .getByRole("textbox", { name: "Source first" })
    .fill("saved A");
  await expect(savedGroup).toContainText(/saved in this browser/i);
  await localEditor.fill("current C");
  await otherPage.evaluate(() => window.demo.releaseSave());
  await expect(localGroup).toContainText(/draft conflict/i);

  const keepCurrent = localGroup.getByRole("button", {
    name: "Keep my draft",
  });
  await expect(keepCurrent).toBeVisible();
  await keepCurrent.click();
  await expect(localGroup).toContainText(/saved in this browser/i);
  const stored = await otherPage.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft("shared", "first");
    } finally {
      store.close();
    }
  });
  expect(stored.source).toBe("current C");
  expect(stored.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source: "saved A" }),
      expect.objectContaining({ source: "submitted B" }),
    ]),
  );

  await otherPage.reload();
  await expect(otherPage.locator("html")).toHaveAttribute("data-ready", "true");
  const reopened = otherPage.getByRole("group", { name: "first workbench" });
  await expect
    .poll(() =>
      editorText(reopened.getByRole("textbox", { name: "Source first" })),
    )
    .toBe("current C");
  await expect(
    reopened.getByRole("button", { name: "Use stored alternative 1" }),
  ).toBeVisible();
  await expect(
    reopened.getByRole("button", { name: "Use stored alternative 2" }),
  ).toBeVisible();
});

test("edits after a visible stale conflict stay recoverable when saved draft is chosen", async ({
  page,
  context,
}) => {
  await page.goto("/?course=shared");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const otherPage = await context.newPage();
  await otherPage.goto("/?course=shared");
  await expect(otherPage.locator("html")).toHaveAttribute("data-ready", "true");

  const savedGroup = page.getByRole("group", { name: "first workbench" });
  const localGroup = otherPage.getByRole("group", {
    name: "first workbench",
  });
  await savedGroup
    .getByRole("textbox", { name: "Source first" })
    .fill("saved A");
  await expect(savedGroup).toContainText(/saved in this browser/i);
  const localEditor = localGroup.getByRole("textbox", {
    name: "Source first",
  });
  await localEditor.fill("submitted B");
  await expect(localGroup).toContainText(/draft conflict/i);
  await localEditor.fill("intermediate C");
  await localEditor.fill("current D");
  const useSaved = localGroup.getByRole("button", {
    name: "Use saved draft",
  });
  await expect(useSaved).toBeVisible();
  await useSaved.click();
  await expect.poll(() => editorText(localEditor)).toBe("saved A");

  const stored = await otherPage.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft("shared", "first");
    } finally {
      store.close();
    }
  });
  expect(stored.source).toBe("saved A");
  expect(stored.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source: "submitted B" }),
      expect.objectContaining({ source: "current D" }),
    ]),
  );
});

test("edits made before delayed resolution keep the unseen selected version recoverable", async ({
  page,
}) => {
  await page.goto("/?course=shared");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await page.evaluate(async () => {
    const store = await window.demo.newStore();
    const key = {
      courseId: "shared",
      courseRevision: 1,
      blockId: "first",
      exerciseRevision: 1,
    };
    const verification = (source) => ({
      passed: true,
      source,
      exerciseRevision: 1,
      checkRevision: 1,
      executionKey: "synthetic-v1",
      evidence: { fixture: source },
    });
    try {
      await store.saveDraft({
        ...key,
        source: "saved A",
        expectedRevision: 0,
        verification: verification("saved A"),
      });
      await store.saveDraft({
        ...key,
        source: "selected B",
        expectedRevision: 0,
        verification: verification("selected B"),
      });
    } finally {
      store.close();
    }
  });
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await expect.poll(() => editorText(editor)).toBe("saved A");
  await page.evaluate(() => window.demo.pauseNextResolve());
  await first.getByRole("button", { name: "Use stored alternative 1" }).click();
  await expect
    .poll(() => page.evaluate(() => window.demo.resolvePaused()))
    .toBe(true);
  await editor.fill("new local C");
  await page.evaluate(() => window.demo.releaseResolve());
  await expect(
    first.getByRole("button", { name: "Use stored alternative 1" }),
  ).toBeVisible();
  await expect.poll(() => editorText(editor)).toBe("new local C");

  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 3000 }),
    first.getByRole("button", { name: "Export backup for first" }).click(),
  ]);
  const backup = JSON.parse(await readFile(await download.path(), "utf8"));
  const draft = backup.drafts.find((item) => item.blockId === "first");
  expect([
    draft.source,
    ...draft.alternatives.map((item) => item.source),
  ]).toEqual(expect.arrayContaining(["saved A", "selected B", "new local C"]));

  const stored = await page.evaluate(async () => {
    window.demo.dispose("first");
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft("shared", "first");
    } finally {
      store.close();
    }
  });
  expect([
    stored.source,
    ...stored.alternatives.map((item) => item.source),
  ]).toEqual(expect.arrayContaining(["saved A", "selected B"]));
});

test("conflict-only stored draft offers its recoverable source before editing", async ({
  page,
}) => {
  await page.goto("/?course=shared");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const seed = await page.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      return await store.saveDraft({
        courseId: "shared",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        source: "recoverable work",
        expectedRevision: 4,
      });
    } finally {
      store.close();
    }
  });
  expect(seed.status).toBe("conflict");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  await expect(first).toContainText(/draft conflict/i);
  const choose = first.getByRole("button", {
    name: "Use stored alternative 1",
  });
  await expect(choose).toBeVisible();
  await choose.click();
  await expect
    .poll(() =>
      editorText(first.getByRole("textbox", { name: "Source first" })),
    )
    .toBe("recoverable work");
  await expect(first).toContainText(/saved in this browser/i);
  const restored = await page.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft("shared", "first");
    } finally {
      store.close();
    }
  });
  expect(restored).toMatchObject({ source: "recoverable work", revision: 1 });
});

test("unsupported actions stay hidden and output keeps its text structure", async ({
  page,
}) => {
  await page.goto("/?noformat");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  await expect(first.getByRole("button", { name: "Format first" })).toHaveCount(
    0,
  );
  await first.getByRole("button", { name: "Run first" }).click();
  await page.evaluate(() =>
    window.demo.complete("first", "run", {
      kind: "success",
      stdout: "hello\n",
      details: "compiler warning",
    }),
  );
  await expect
    .poll(() =>
      first
        .locator("pre")
        .first()
        .evaluate((element) => element.textContent),
    )
    .toBe("hello\n");
  const details = first.getByText("Details", { exact: true });
  await expect(details).toBeVisible();
  await expect(first.getByText("compiler warning")).not.toBeVisible();
  await details.click();
  await expect(first.getByText("compiler warning")).toBeVisible();
});

test("failure categories remain distinct and cannot verify a source", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const run = first.getByRole("button", { name: "Run first" });
  for (const kind of [
    "compile-error",
    "runtime-error",
    "incomplete",
    "timeout",
    "cancelled",
    "service-error",
  ]) {
    await run.click();
    await page.evaluate(
      (failureKind) =>
        window.demo.complete("first", "run", {
          kind: failureKind,
          details: `synthetic ${failureKind}`,
        }),
      kind,
    );
    await expect(first).toContainText(kind);
    await expect(first).not.toContainText(/current source verified/i);
  }
});

test("failed Check is distinct from an incomplete or unavailable Check", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const check = first.getByRole("button", { name: "Check first" });

  await check.click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      verification: {
        passed: false,
        source: "one",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "synthetic-failure",
      },
    }),
  );
  await expect(first).toContainText("Check did not pass");
  await expect(first).not.toContainText(/current source verified/i);

  await check.click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "incomplete",
      details: "tests skipped",
    }),
  );
  await expect(first).toContainText("Check failed (incomplete)");
  await expect(first).not.toContainText("Check did not pass");

  await check.click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "service-error",
      details: "service unavailable",
    }),
  );
  await expect(first).toContainText("Check failed (service-error)");
  await expect(first).not.toContainText("Check did not pass");
});

test("matching failed Check clears an earlier pass from current draft, export, and reload", async ({
  page,
}) => {
  await page.goto("/?course=negative-check");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const check = first.getByRole("button", { name: "Check first" });
  const evidence = {
    source: "one",
    exerciseRevision: 1,
    checkRevision: 1,
    executionKey: "synthetic-v1",
  };

  await check.click();
  await page.evaluate(
    (verification) =>
      window.demo.complete("first", "check", {
        kind: "success",
        verification: {
          ...verification,
          passed: true,
          evidence: "earlier pass",
        },
      }),
    evidence,
  );
  await expect(first).toContainText("Current source verified.");
  await expect(first.getByLabel("Save status first")).toContainText(
    "Saved in this browser.",
  );

  await check.click();
  await page.evaluate(
    (verification) =>
      window.demo.complete("first", "check", {
        kind: "success",
        stdout: "test checks::one ... FAILED",
        verification: {
          ...verification,
          passed: false,
          evidence: "failed recheck",
        },
      }),
    evidence,
  );
  await expect(first).toContainText("test checks::one ... FAILED");
  await expect(first).not.toContainText("Current source verified.");

  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 3000 }),
    first.getByRole("button", { name: "Export backup for first" }).click(),
  ]);
  const exported = JSON.parse(await readFile(await download.path(), "utf8"));
  const draft = exported.drafts.find((item) => item.blockId === "first");
  expect(draft.source).toBe("one");
  expect(draft.verification).toBeUndefined();

  await expect(first.getByLabel("Save status first")).toContainText(
    "Saved in this browser.",
  );
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await expect(
    page.getByRole("group", { name: "first workbench" }),
  ).not.toContainText("Current source verified.");
  const stored = await page.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft("negative-check", "first");
    } finally {
      store.close();
    }
  });
  expect(stored.verification).toBeUndefined();
});

test("stale failed Check cannot revoke a newer source pass", async ({
  page,
}) => {
  await page.goto("/?course=negative-check-stale");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  const check = first.getByRole("button", { name: "Check first" });

  await check.click();
  await editor.fill("new source");
  await check.click();
  await page.evaluate(() =>
    window.demo.completeSource("first", "check", "new source", {
      kind: "success",
      verification: {
        passed: true,
        source: "new source",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "new pass",
      },
    }),
  );
  await expect(first).toContainText("Current source verified.");
  await page.evaluate(() =>
    window.demo.completeSource("first", "check", "one", {
      kind: "success",
      verification: {
        passed: false,
        source: "one",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "old failure",
      },
    }),
  );
  await expect(first).toContainText("Current source verified.");
  await expect.poll(() => editorText(editor)).toBe("new source");
});

test("narrow layout scrolls long source without document overflow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await editor.fill("x".repeat(200));
  const widths = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth,
    editorScroll: document.querySelector(".cm-scroller")?.scrollWidth,
    editorClient: document.querySelector(".cm-scroller")?.clientWidth,
  }));
  expect(widths.document).toBeLessThanOrEqual(widths.viewport);
  expect(widths.editorScroll).toBeGreaterThan(widths.editorClient);
});

test("keyboard focus leaves editor and reaches its controls", async ({
  page,
  browserName,
}) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  const exportButton = first.getByRole("button", {
    name: "Export backup for first",
  });
  const runButton = first.getByRole("button", { name: "Run first" });
  await editor.focus();
  await editor.press("Tab");
  await expect(editor).not.toBeFocused();
  if (browserName === "webkit") {
    await editor.focus();
    await editor.press("Alt+Tab");
  }
  await expect(exportButton).toBeFocused();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(runButton).toBeFocused();
});

test("enhanced editor replaces a selection and supports Undo and Redo without restoring stale proof", async ({
  page,
}) => {
  await page.goto("/?course=keyboard-undo-redo");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await first.getByRole("button", { name: "Check first" }).click();
  await expect
    .poll(() => page.evaluate(() => window.demo.pending()))
    .toContainEqual({ blockId: "first", action: "check", source: "one" });
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      verification: {
        passed: true,
        source: "one",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "keyboard-pass",
      },
    }),
  );
  await expect(first).toContainText("Current source verified.");

  await editor.focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText("replacement");
  await expect.poll(() => editorText(editor)).toBe("replacement");
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => editorText(editor)).toBe("one");
  await expect(editor).toBeFocused();
  await expect(first).not.toContainText("Current source verified.");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(() => editorText(editor)).toBe("replacement");
  await expect(editor).toBeFocused();
});

test("textarea fallback can edit and Run after enhanced editor failure", async ({
  page,
}) => {
  await page.goto("/?editor=fail");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const first = page.getByRole("group", { name: "first workbench" });
  const textarea = first.getByRole("textbox", { name: "Source first" });
  await expect(textarea).toHaveJSProperty("tagName", "TEXTAREA");
  await textarea.fill("fallback source");
  await first.getByRole("button", { name: "Run first" }).click();
  await page.evaluate(() =>
    window.demo.complete("first", "run", {
      kind: "success",
      stdout: "fallback ran",
    }),
  );
  await expect(first).toContainText("fallback ran");
  await expect(textarea).toHaveValue("fallback source");
});
