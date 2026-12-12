import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { expect, test } from "playwright/test";
import {
  clickChapter,
  openCourseMenu,
  openCourseRestore,
} from "./reader-test-helpers.mjs";

const fixture = resolve("tests/fixtures/hosted-mixed");
const localSource = "pub fn sum_even(limit: u32) -> u32 { limit }";
const importedSource = "pub fn sum_even(limit: u32) -> u32 { limit + 1 }";
let temporary;
let server;
let origin;

function backup() {
  return {
    schemaVersion: 1,
    courseId: "hosted-mixed",
    courseRevision: 1,
    drafts: [
      {
        blockId: "even-sum",
        courseRevision: 1,
        exerciseRevision: 1,
        source: importedSource,
        revision: 1,
        alternatives: [],
      },
      {
        blockId: "lab-two",
        courseRevision: 1,
        exerciseRevision: 1,
        source: "SELECT * FROM users",
        revision: 1,
        alternatives: [],
      },
      {
        blockId: "retired-id",
        courseRevision: 1,
        exerciseRevision: 1,
        source: "historical source",
        revision: 1,
        alternatives: [],
      },
    ],
  };
}

async function downloadedBackup(page) {
  await openCourseMenu(page);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Back up course" }).click(),
  ]);
  return JSON.parse(await readFile(await download.path(), "utf8"));
}

const restoreStatus = (page) =>
  page.locator("section.course-backup > .course-backup-status");

async function holdDraftSave(page, blockId, source) {
  await page.addInitScript(
    ({ blockId, source }) => {
      const heldTransactions = new WeakSet();
      const originalTransaction = IDBDatabase.prototype.transaction;
      const originalPut = IDBObjectStore.prototype.put;
      const control = {
        paused: false,
        used: false,
        completion: null,
        release() {
          const complete = this.completion;
          this.completion = null;
          this.paused = false;
          complete?.();
        },
      };
      IDBDatabase.prototype.transaction = function (...args) {
        const transaction = originalTransaction.apply(this, args);
        return new Proxy(transaction, {
          get(target, key) {
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
          set(target, key, value) {
            if (key === "oncomplete") {
              target.oncomplete = (event) => {
                if (heldTransactions.has(target)) {
                  control.paused = true;
                  control.completion = () => value(event);
                } else {
                  value(event);
                }
              };
              return true;
            }
            return Reflect.set(target, key, value, target);
          },
        });
      };
      IDBObjectStore.prototype.put = function (value, ...args) {
        if (
          !control.used &&
          value?.blockId === blockId &&
          value?.source === source
        ) {
          control.used = true;
          heldTransactions.add(this.transaction);
        }
        return originalPut.call(this, value, ...args);
      };
      window.readerImportSaveHold = control;
    },
    { blockId, source },
  );
}

test.beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), "reader-import-"));
  const output = join(temporary, "hosted");
  const result = spawnSync(
    process.execPath,
    ["src/authoring/build.mjs", fixture, output, join(fixture, "registry.mjs")],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr || result.stdout).toBe(0);

  server = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const filename = resolve(output, `.${pathname}`);
    if (!filename.startsWith(`${output}${sep}`)) {
      response.writeHead(404).end("not found");
      return;
    }
    try {
      const body = await readFile(filename);
      const contentType =
        {
          ".html": "text/html",
          ".js": "text/javascript",
          ".css": "text/css",
          ".wasm": "application/wasm",
        }[extname(filename)] ?? "application/octet-stream";
      response.writeHead(200, { "content-type": contentType }).end(body);
    } catch {
      response.writeHead(404).end("not found");
    }
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  origin = `http://127.0.0.1:${server.address().port}`;
});

test.afterAll(async () => {
  if (server) await new Promise((closed) => server.close(closed));
  if (temporary) await rm(temporary, { recursive: true, force: true });
});

test("reader previews a v1 backup before applying and keeps local work recoverable", async ({
  page,
}) => {
  const rustRequests = [];
  await page.route("https://play.rust-lang.org/**", (route) => {
    rustRequests.push(route.request());
    return route.abort();
  });
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await exercise.getByRole("textbox").fill(localSource);
  await expect(exercise.getByLabel("Save status even-sum")).toContainText(
    "Saved in this browser",
  );

  const input = page.locator('input[type="file"]');
  await expect(input).toHaveCount(1);
  await input.setInputFiles({
    name: "course-backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup())),
  });
  await expect(page.getByText(/retired-id/).first()).toBeVisible();
  await expect(page.getByText(/lab-two/).first()).toBeVisible();
  await expect(exercise.getByRole("textbox")).toContainText(localSource);
  const before = await downloadedBackup(page, exercise);
  expect(
    before.drafts.find((draft) => draft.blockId === "even-sum").source,
  ).toBe(localSource);
  expect(before.drafts.some((draft) => draft.blockId === "retired-id")).toBe(
    false,
  );

  await openCourseRestore(page);
  await page.getByRole("button", { name: /apply/i }).click();
  await expect(exercise.getByRole("textbox")).toContainText(importedSource);
  const after = await downloadedBackup(page, exercise);
  const restored = after.drafts.find((draft) => draft.blockId === "even-sum");
  expect(restored.source).toBe(importedSource);
  expect(
    restored.alternatives.some((draft) => draft.source === localSource),
  ).toBe(true);
  expect(after.drafts.some((draft) => draft.blockId === "retired-id")).toBe(
    true,
  );
  expect(after.drafts.some((draft) => draft.blockId === "lab-two")).toBe(true);
  expect(rustRequests).toHaveLength(0);
});

test("Course restore opens, applies and backs up at tablet width", async ({
  page,
}) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await exercise.getByRole("textbox").fill(localSource);
  await expect(exercise.getByLabel("Save status even-sum")).toContainText(
    "Saved in this browser",
  );
  await openCourseMenu(page);
  const restore = page.locator("details.course-backup");
  await restore.locator(":scope > summary").click();
  await expect(restore).toHaveJSProperty("open", true);

  await page.locator('input[type="file"]').setInputFiles({
    name: "course-backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup())),
  });

  await expect(page.getByText(/retired-id/).first()).toBeVisible();
  await expect(page.getByRole("button", { name: /apply/i })).toBeVisible();
  await page.getByRole("button", { name: /apply/i }).click();
  await expect(
    restoreStatus(page),
  ).toContainText(/restored/i);

  const exported = await downloadedBackup(page, exercise);
  expect(
    exported.drafts.some((draft) => draft.blockId === "retired-id"),
  ).toBe(true);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test("conflict-only backup previews recoverable choices without selecting one", async ({
  page,
}) => {
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await exercise.getByRole("textbox").fill(localSource);
  await expect(exercise.getByLabel("Save status even-sum")).toContainText(
    "Saved in this browser",
  );

  const choiceB = "pub fn sum_even(limit: u32) -> u32 { limit + 2 }";
  const choiceC = "pub fn sum_even(limit: u32) -> u32 { limit + 3 }";
  const incoming = backup();
  incoming.drafts = [
    {
      blockId: "even-sum",
      courseRevision: 1,
      exerciseRevision: 1,
      source: null,
      revision: 0,
      alternatives: [choiceB, choiceC].map((source) => ({
        source,
        courseRevision: 1,
        exerciseRevision: 1,
        expectedRevision: 0,
      })),
    },
  ];
  await page.locator('input[type="file"]').setInputFiles({
    name: "choices.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(incoming)),
  });
  await expect(
    page.getByText(/even-sum.*(?:recoverable|alternative|no selected)/i),
  ).toBeVisible();
  await page.getByRole("button", { name: /apply/i }).click();
  await expect(exercise.getByRole("textbox")).toContainText(localSource);
  const exported = await downloadedBackup(page, exercise);
  const record = exported.drafts.find((draft) => draft.blockId === "even-sum");
  expect(record.source).toBe(localSource);
  expect(record.alternatives.some((choice) => choice.source === choiceB)).toBe(
    true,
  );
  expect(record.alternatives.some((choice) => choice.source === choiceC)).toBe(
    true,
  );
});

test("a changed draft in another tab requires a fresh preview and another Apply", async ({
  page,
}) => {
  const competingSource = "pub fn sum_even(limit: u32) -> u32 { limit + 5 }";
  await page.goto(`${origin}/index.html#practice/next`);
  const incoming = backup();
  incoming.drafts = incoming.drafts.slice(0, 1);
  await page.locator('input[type="file"]').setInputFiles({
    name: "stale-backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(incoming)),
  });
  await expect(page.getByText(/even-sum.*new record/i)).toBeVisible();

  const otherTab = await page.context().newPage();
  try {
    await otherTab.goto(`${origin}/index.html#basics/even-sum`);
    const competingExercise = otherTab.locator("#even-sum");
    await competingExercise.getByRole("textbox").fill(competingSource);
    await expect(
      competingExercise.getByLabel("Save status even-sum"),
    ).toContainText("Saved in this browser");

    await page.getByRole("button", { name: /apply/i }).click();
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: /changed|stale|review.*again/i }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: /apply/i })).toBeVisible();
    const afterStale = await downloadedBackup(otherTab, competingExercise);
    expect(
      afterStale.drafts.find((draft) => draft.blockId === "even-sum").source,
    ).toBe(competingSource);
  } finally {
    await otherTab.close();
  }

  await page.getByRole("button", { name: /apply/i }).click();
  await clickChapter(page, "Basics");
  await expect(page.locator("#even-sum").getByRole("textbox")).toContainText(
    importedSource,
  );
});

test("an edit made while restore waits for a save is preserved before reconfirmation", async ({
  page,
}) => {
  const latestSource = "pub fn sum_even(limit: u32) -> u32 { limit + 9 }";
  const heldLabSource = "SELECT * FROM users WHERE id = 9";
  await holdDraftSave(page, "lab-one", heldLabSource);

  try {
    await page.goto(`${origin}/index.html#basics/even-sum`);
    const exercise = page.locator("#even-sum");
    await exercise.getByRole("textbox").fill(localSource);
    await expect(exercise.getByLabel("Save status even-sum")).toContainText(
      "Saved in this browser",
    );
    const incoming = backup();
    incoming.drafts = incoming.drafts.slice(0, 1);
    await page.locator('input[type="file"]').setInputFiles({
      name: "held-save-backup.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(incoming)),
    });
    await expect(page.getByRole("button", { name: /apply/i })).toBeVisible();

    await page.locator("#lab-one").getByRole("textbox").fill(heldLabSource);
    await expect
      .poll(() => page.evaluate(() => window.readerImportSaveHold.paused))
      .toBe(true);
    await page.getByRole("button", { name: /apply/i }).click();
    await expect(
      restoreStatus(page)
        .filter({ hasText: /saving|waiting/i }),
    ).toBeVisible();
    await exercise.getByRole("textbox").fill(latestSource);
    await page.evaluate(() => window.readerImportSaveHold.release());

    await expect(
      restoreStatus(page)
        .filter({ hasText: /changed|stale|review.*again/i }),
    ).toBeVisible();
    const beforeReconfirm = await downloadedBackup(page, exercise);
    expect(
      beforeReconfirm.drafts.find((draft) => draft.blockId === "even-sum")
        .source,
    ).toBe(latestSource);
    await openCourseRestore(page);
    await page.getByRole("button", { name: /apply/i }).click();
    await expect(exercise.getByRole("textbox")).toContainText(importedSource);
    await expect(exercise).not.toContainText("Current source verified.");
    const after = await downloadedBackup(page, exercise);
    expect(
      after.drafts
        .find((draft) => draft.blockId === "even-sum")
        .alternatives.some((draft) => draft.source === latestSource),
    ).toBe(true);
  } finally {
    await page
      .evaluate(() => window.readerImportSaveHold?.release())
      .catch(() => {});
  }
});

test("an unfinished Check cannot verify the imported editor after restore", async ({
  page,
}) => {
  let revealCheck;
  const checkRequested = new Promise((resolve) => {
    revealCheck = resolve;
  });
  await page.route("https://play.rust-lang.org/**", (route) => {
    revealCheck(route);
  });
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await exercise.getByRole("textbox").fill(localSource);
  await expect(exercise.getByLabel("Save status even-sum")).toContainText(
    "Saved in this browser",
  );
  const incoming = backup();
  incoming.drafts = incoming.drafts.slice(0, 1);
  await page.locator('input[type="file"]').setInputFiles({
    name: "late-check.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(incoming)),
  });
  await expect(page.getByRole("button", { name: /apply/i })).toBeVisible();
  await exercise.getByRole("button", { name: "Check even-sum" }).click();
  const heldRoute = await checkRequested;
  await openCourseRestore(page);
  await page.getByRole("button", { name: /apply/i }).click();
  await expect(exercise.getByRole("textbox")).toContainText(importedSource);

  const names = ["zero", "one", "six", "seven", "thousand"];
  await heldRoute.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      success: true,
      exitDetail: "exit code: 0",
      stdout: [
        "running 5 tests",
        ...names.map((name) => `test checks::${name} ... ok`),
        "test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
      ].join("\n"),
      stderr: "",
    }),
  });
  await page.evaluate(
    () =>
      new Promise((resolveFrame) =>
        requestAnimationFrame(() => requestAnimationFrame(resolveFrame)),
      ),
  );
  await expect(exercise).not.toContainText("Current source verified.");
  const exported = await downloadedBackup(page, exercise);
  expect(
    exported.drafts.find((draft) => draft.blockId === "even-sum").verification,
  ).toBeUndefined();
});

test("a saved import with a failed editor refresh stays saved and offers reload", async ({
  page,
}) => {
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await exercise.getByRole("textbox").fill(localSource);
  await expect(exercise.getByLabel("Save status even-sum")).toContainText(
    "Saved in this browser",
  );
  const incoming = backup();
  incoming.drafts = incoming.drafts.slice(0, 1);
  await page.locator('input[type="file"]').setInputFiles({
    name: "refresh-failure.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(incoming)),
  });
  await expect(page.getByRole("button", { name: /apply/i })).toBeVisible();

  await page.evaluate((source) => {
    const originalGet = IDBObjectStore.prototype.get;
    const originalPut = IDBObjectStore.prototype.put;
    let importedWriteQueued = false;
    IDBObjectStore.prototype.put = function (value, ...args) {
      if (value?.source === source && value?.blockId === "even-sum") {
        importedWriteQueued = true;
      }
      return originalPut.call(this, value, ...args);
    };
    IDBObjectStore.prototype.get = function (key, ...args) {
      if (importedWriteQueued && Array.isArray(key) && key[1] === "even-sum") {
        importedWriteQueued = false;
        IDBObjectStore.prototype.get = originalGet;
        IDBObjectStore.prototype.put = originalPut;
        window.readerImportFaultInjected = true;
        throw new Error("Simulated editor refresh failure");
      }
      return originalGet.call(this, key, ...args);
    };
  }, importedSource);

  await page.getByRole("button", { name: /apply/i }).click();
  await expect
    .poll(() => page.evaluate(() => window.readerImportFaultInjected))
    .toBe(true);
  await expect(restoreStatus(page)).toContainText(
    /saved.*could not refresh|saved.*failed to refresh/i,
  );
  await expect(
    page.getByRole("button", { name: "Reload reader" }),
  ).toBeVisible();
  await expect(exercise.getByRole("textbox")).toHaveCount(0);

  await page.getByRole("button", { name: "Reload reader" }).click();
  await expect(page.locator("#even-sum").getByRole("textbox")).toContainText(
    importedSource,
  );
  const exported = await downloadedBackup(page, page.locator("#even-sum"));
  const restored = exported.drafts.find(
    (draft) => draft.blockId === "even-sum",
  );
  expect(restored.source).toBe(importedSource);
  expect(
    restored.alternatives.some((draft) => draft.source === localSource),
  ).toBe(true);
});

test("reader rejects invalid and oversized backup files without changing progress", async ({
  page,
}) => {
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await exercise.getByRole("textbox").fill(localSource);
  await expect(exercise.getByLabel("Save status even-sum")).toContainText(
    "Saved in this browser",
  );
  const input = page.locator('input[type="file"]');
  const wrongCourse = { ...backup(), courseId: "another-course" };
  const newerSchema = { ...backup(), schemaVersion: 3 };
  const newerRevision = { ...backup(), courseRevision: 2 };
  for (const [name, content, message] of [
    ["malformed.json", "{broken", /not a valid course backup/i],
    ["other-course.json", JSON.stringify(wrongCourse), /different course/i],
    ["newer-schema.json", JSON.stringify(newerSchema), /newer format/i],
    [
      "newer-course.json",
      JSON.stringify(newerRevision),
      /different course revision/i,
    ],
  ]) {
    await input.setInputFiles({
      name,
      mimeType: "application/json",
      buffer: Buffer.from(content),
    });
    await expect(restoreStatus(page)).toContainText(message);
    await expect(page.getByRole("button", { name: /apply/i })).toHaveCount(0);
  }

  await input.setInputFiles({
    name: "guidance-backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        courseId: "hosted-mixed",
        courseRevision: 1,
        drafts: [],
        reveals: [
          {
            blockId: "retired-id",
            guidanceRevision: 3,
            hintIds: ["historical-hint"],
            solutionViewed: false,
          },
        ],
      }),
    ),
  });
  await expect(page.locator(".course-backup-preview")).toContainText(
    /guidance reveal effects/i,
  );
  await expect(page.locator(".course-backup-preview")).toContainText(
    "retired-id",
  );
  await expect(page.getByRole("button", { name: /apply/i })).toBeVisible();
  await page.getByRole("button", { name: /cancel import/i }).click();

  await page.evaluate(() => {
    const originalText = File.prototype.text;
    window.readerImportTextReads = 0;
    File.prototype.text = function (...args) {
      window.readerImportTextReads += 1;
      return originalText.apply(this, args);
    };
  });
  await input.setInputFiles({
    name: "oversized.json",
    mimeType: "application/json",
    buffer: Buffer.alloc(8 * 1024 * 1024 + 1, 32),
  });
  await expect(restoreStatus(page)).toContainText(
    /8 MiB size limit/i,
  );
  expect(await page.evaluate(() => window.readerImportTextReads)).toBe(0);
  await expect(page.getByRole("button", { name: /apply/i })).toHaveCount(0);
  await expect(exercise.getByRole("textbox")).toContainText(localSource);
  const exported = await downloadedBackup(page, exercise);
  expect(
    exported.drafts.find((draft) => draft.blockId === "even-sum").source,
  ).toBe(localSource);
});

test("failed preservation leaves the editor usable and latest work exportable", async ({
  page,
}) => {
  const latestSource = "pub fn sum_even(limit: u32) -> u32 { limit + 13 }";
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await exercise.getByRole("textbox").fill(localSource);
  await expect(exercise.getByLabel("Save status even-sum")).toContainText(
    "Saved in this browser",
  );
  const incoming = backup();
  incoming.drafts = incoming.drafts.slice(0, 1);
  await page.locator('input[type="file"]').setInputFiles({
    name: "preservation-failure.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(incoming)),
  });
  await expect(page.getByRole("button", { name: /apply/i })).toBeVisible();

  await page.evaluate(() => {
    const originalGet = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key, ...args) {
      if (Array.isArray(key) && key[1] === "even-sum") {
        IDBObjectStore.prototype.get = originalGet;
        window.readerPreservationFaultInjected = true;
        throw new Error("Simulated preservation read failure");
      }
      return originalGet.call(this, key, ...args);
    };
  });
  await page.getByRole("button", { name: /apply/i }).click();
  await expect
    .poll(() => page.evaluate(() => window.readerPreservationFaultInjected))
    .toBe(true);
  await expect(restoreStatus(page)).toContainText(
    /could not be confirmed|not applied/i,
  );
  await exercise.getByRole("textbox").fill(latestSource);
  const exported = await downloadedBackup(page, exercise);
  expect(
    exported.drafts.find((draft) => draft.blockId === "even-sum").source,
  ).toBe(latestSource);
  await expect(exercise.getByRole("textbox")).toContainText(latestSource);
});

test("newer file selection and cancellation prevent a late preview from applying", async ({
  page,
}) => {
  const newerSource = "pub fn sum_even(limit: u32) -> u32 { limit + 14 }";
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await exercise.getByRole("textbox").fill(localSource);
  await expect(exercise.getByLabel("Save status even-sum")).toContainText(
    "Saved in this browser",
  );
  await page.evaluate(() => {
    const originalText = File.prototype.text;
    window.holdNextImportFile = true;
    File.prototype.text = function (...args) {
      const reading = originalText.apply(this, args);
      if (!window.holdNextImportFile) return reading;
      window.holdNextImportFile = false;
      return new Promise((resolve) => {
        window.releaseImportFile = () => resolve(reading);
      });
    };
  });
  const input = page.locator('input[type="file"]');
  await input.setInputFiles({
    name: "older-selection.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup())),
  });
  await expect(restoreStatus(page)).toContainText(/reading/i);
  const newer = backup();
  newer.drafts = [{ ...newer.drafts[0], source: newerSource }];
  await input.setInputFiles({
    name: "newer-selection.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(newer)),
  });
  await expect(page.getByRole("button", { name: /apply/i })).toBeVisible();
  await page.evaluate(() => window.releaseImportFile());
  await expect(page.getByText(/retired-id/)).toHaveCount(0);
  await page.getByRole("button", { name: /apply/i }).click();
  await expect(exercise.getByRole("textbox")).toContainText(newerSource);

  await page.evaluate(() => {
    window.holdNextImportFile = true;
  });
  await input.setInputFiles({
    name: "cancelled-selection.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup())),
  });
  await expect(restoreStatus(page)).toContainText(/reading/i);
  await page.getByRole("button", { name: "Cancel import" }).click();
  await page.evaluate(() => window.releaseImportFile());
  await expect(page.getByRole("button", { name: /apply/i })).toHaveCount(0);
  await expect(exercise.getByRole("textbox")).toContainText(newerSource);
  const exported = await downloadedBackup(page, exercise);
  expect(
    exported.drafts.find((draft) => draft.blockId === "even-sum").source,
  ).toBe(newerSource);
  expect(exported.drafts.some((draft) => draft.blockId === "retired-id")).toBe(
    false,
  );
});

test("duplicate Apply intent commits the reviewed backup once", async ({
  page,
}) => {
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await exercise.getByRole("textbox").fill(localSource);
  await expect(exercise.getByLabel("Save status even-sum")).toContainText(
    "Saved in this browser",
  );
  const incoming = backup();
  incoming.drafts = incoming.drafts.slice(0, 1);
  await page.locator('input[type="file"]').setInputFiles({
    name: "duplicate-apply.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(incoming)),
  });
  await expect(page.getByRole("button", { name: /apply/i })).toBeVisible();
  await page.evaluate((source) => {
    const originalPut = IDBObjectStore.prototype.put;
    window.readerImportWrites = 0;
    IDBObjectStore.prototype.put = function (value, ...args) {
      if (value?.source === source && value?.blockId === "even-sum") {
        window.readerImportWrites += 1;
      }
      return originalPut.call(this, value, ...args);
    };
    const apply = document.querySelector(".apply-course-backup");
    apply.click();
    apply.click();
  }, importedSource);
  await expect(exercise.getByRole("textbox")).toContainText(importedSource);
  expect(await page.evaluate(() => window.readerImportWrites)).toBe(1);
});

test("navigation requested during a held save waits and preserves the imported draft", async ({
  page,
}) => {
  const heldLabSource = "SELECT * FROM users WHERE id = 9";
  await holdDraftSave(page, "lab-one", heldLabSource);
  try {
    await page.goto(`${origin}/index.html#basics/even-sum`);
    const exercise = page.locator("#even-sum");
    await exercise.getByRole("textbox").fill(localSource);
    await expect(exercise.getByLabel("Save status even-sum")).toContainText(
      "Saved in this browser",
    );
    const incoming = backup();
    incoming.drafts = incoming.drafts.slice(0, 1);
    await page.locator('input[type="file"]').setInputFiles({
      name: "navigation-pending.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(incoming)),
    });
    await expect(page.getByRole("button", { name: /apply/i })).toBeVisible();
    await page.locator("#lab-one").getByRole("textbox").fill(heldLabSource);
    await expect
      .poll(() => page.evaluate(() => window.readerImportSaveHold.paused))
      .toBe(true);
    await page.getByRole("button", { name: /apply/i }).click();
    await expect(restoreStatus(page)).toContainText(
      /saving|waiting/i,
    );
    await clickChapter(page, "Practice");
    await page.evaluate(() => window.readerImportSaveHold.release());
    await expect(page).toHaveURL(/#practice\/next$/);
    await clickChapter(page, "Basics");
    await expect(page.locator("#even-sum").getByRole("textbox")).toContainText(
      importedSource,
    );
  } finally {
    await page
      .evaluate(() => window.readerImportSaveHold?.release())
      .catch(() => {});
  }
});

test("cancelling while restore waits for a save leaves the backup unapplied", async ({
  page,
}) => {
  const heldLabSource = "SELECT * FROM users WHERE id = 9";
  await holdDraftSave(page, "lab-one", heldLabSource);
  try {
    await page.goto(`${origin}/index.html#basics/even-sum`);
    const exercise = page.locator("#even-sum");
    await exercise.getByRole("textbox").fill(localSource);
    await expect(exercise.getByLabel("Save status even-sum")).toContainText(
      "Saved in this browser",
    );
    await page.locator('input[type="file"]').setInputFiles({
      name: "cancel-preservation.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(backup())),
    });
    await expect(page.getByRole("button", { name: /apply/i })).toBeVisible();
    await page.locator("#lab-one").getByRole("textbox").fill(heldLabSource);
    await expect
      .poll(() => page.evaluate(() => window.readerImportSaveHold.paused))
      .toBe(true);
    await page.getByRole("button", { name: /apply/i }).click();
    await expect(restoreStatus(page)).toContainText(
      /saving|waiting/i,
    );
    await page.getByRole("button", { name: "Cancel import" }).click();
    await page.evaluate(() => window.readerImportSaveHold.release());
    await expect(restoreStatus(page)).toContainText(
      /cancelled/i,
    );
    await expect(exercise.getByRole("textbox")).toContainText(localSource);
    const exported = await downloadedBackup(page, exercise);
    expect(
      exported.drafts.find((draft) => draft.blockId === "even-sum").source,
    ).toBe(localSource);
    expect(
      exported.drafts.some((draft) => draft.blockId === "retired-id"),
    ).toBe(false);
  } finally {
    await page
      .evaluate(() => window.readerImportSaveHold?.release())
      .catch(() => {});
  }
});

test("restoring source drafts keeps the current SQL course session", async ({
  page,
}) => {
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const rust = page.locator("#even-sum");
  await rust.getByRole("textbox").fill(localSource);
  await expect(rust.getByLabel("Save status even-sum")).toContainText(
    "Saved in this browser",
  );
  const firstLab = page.locator("#lab-one");
  await firstLab
    .getByRole("textbox")
    .fill("INSERT INTO users VALUES (9, 'Kai')");
  await firstLab.getByRole("button", { name: "Run lab-one" }).click();
  await clickChapter(page, "Practice");
  const secondLab = page.locator("#lab-two");
  await secondLab.getByRole("textbox").fill("SELECT * FROM users WHERE id = 9");
  await secondLab.getByRole("button", { name: "Run lab-two" }).click();
  await expect(secondLab.getByLabel("Pagecraft result lab-two")).toContainText(
    "Kai",
  );

  await clickChapter(page, "Basics");
  const incoming = backup();
  incoming.drafts = incoming.drafts.slice(0, 1);
  await page.locator('input[type="file"]').setInputFiles({
    name: "sql-session-restore.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(incoming)),
  });
  await expect(page.getByRole("button", { name: /apply/i })).toBeVisible();
  await expect(page.getByRole("button", { name: /apply/i })).toBeEnabled();
  await page.getByRole("button", { name: /apply/i }).click();
  await expect(rust.getByRole("textbox")).toContainText(importedSource);
  await clickChapter(page, "Practice");
  await secondLab.getByRole("button", { name: "Run lab-two" }).click();
  await expect(secondLab.getByLabel("Pagecraft result lab-two")).toContainText(
    "Kai",
  );
});

test("navigation cancels an unfinished backup file read", async ({ page }) => {
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await exercise.getByRole("textbox").fill(localSource);
  await expect(exercise.getByLabel("Save status even-sum")).toContainText(
    "Saved in this browser",
  );
  await page.evaluate(() => {
    const originalText = File.prototype.text;
    File.prototype.text = function (...args) {
      const reading = originalText.apply(this, args);
      return new Promise((resolve) => {
        window.releaseNavigationImportFile = () => resolve(reading);
      });
    };
  });
  await page.locator('input[type="file"]').setInputFiles({
    name: "navigation-file.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup())),
  });
  await expect(restoreStatus(page)).toContainText(/reading/i);
  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#practice\/next$/);
  await page.evaluate(() => window.releaseNavigationImportFile());
  await expect(page.getByRole("button", { name: /apply/i })).toHaveCount(0);
  await expect(page.getByText(/retired-id/)).toHaveCount(0);
  await clickChapter(page, "Basics");
  await expect(page.locator("#even-sum").getByRole("textbox")).toContainText(
    localSource,
  );
});
