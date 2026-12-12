import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { expect, test } from "playwright/test";
import {
  clickChapter,
  downloadCourseBackup,
  openCourseRestore,
} from "./reader-test-helpers.mjs";

const fixture = resolve("tests/fixtures/guidance-course");
const starter = "pub fn sum_even(limit: u32) -> u32 { limit }";
const solution =
  "pub fn sum_even(limit: u32) -> u32 { (0..=limit).filter(|n| n % 2 == 0).sum() }";
const legacySource = "pub fn sum_even(limit: u32) -> u32 { limit + 2 }";
let temporary;
let server;
let origin;

function successfulCheck() {
  return {
    success: true,
    exitDetail: "exit code: 0",
    stdout: [
      "running 2 tests",
      "test checks::zero ... ok",
      "test checks::six ... ok",
      "",
      "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
      "",
      "running 0 tests",
      "",
      "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
    ].join("\n"),
    stderr: "",
  };
}

const editorText = (editor) =>
  editor.evaluate((element) =>
    element instanceof HTMLTextAreaElement
      ? element.value
      : element.textContent,
  );

test.beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), "exercise-guidance-"));
  const output = join(temporary, "hosted");
  const result = spawnSync(
    process.execPath,
    ["src/authoring/build.mjs", fixture, output, join(fixture, "registry.mjs")],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr || result.stdout).toBe(0);
  const revisionCourse = join(temporary, "guidance-revision2");
  await cp(fixture, revisionCourse, { recursive: true });
  const manifestPath = join(revisionCourse, "course.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.chapters[0].blocks[0].guidance.revision = 2;
  await writeFile(manifestPath, JSON.stringify(manifest));
  const revisionOutput = join(temporary, "hosted-revision2");
  const revisionBuild = spawnSync(
    process.execPath,
    [
      "src/authoring/build.mjs",
      revisionCourse,
      revisionOutput,
      join(fixture, "registry.mjs"),
    ],
    { encoding: "utf8" },
  );
  expect(
    revisionBuild.status,
    revisionBuild.stderr || revisionBuild.stdout,
  ).toBe(0);
  const transitionCourse = join(temporary, "guidance-transition");
  await cp(fixture, transitionCourse, { recursive: true });
  const transitionManifestPath = join(transitionCourse, "course.json");
  const transitionManifest = JSON.parse(
    await readFile(transitionManifestPath, "utf8"),
  );
  const secondExercise = {
    ...transitionManifest.chapters[0].blocks[0],
    id: "other-sum",
    title: "Try another sum",
  };
  delete secondExercise.guidance;
  transitionManifest.chapters.push({
    id: "practice",
    title: "Practice",
    blocks: [secondExercise],
  });
  await writeFile(transitionManifestPath, JSON.stringify(transitionManifest));
  const transitionOutput = join(temporary, "hosted-transition");
  const transitionBuild = spawnSync(
    process.execPath,
    [
      "src/authoring/build.mjs",
      transitionCourse,
      transitionOutput,
      join(fixture, "registry.mjs"),
    ],
    { encoding: "utf8" },
  );
  expect(
    transitionBuild.status,
    transitionBuild.stderr || transitionBuild.stdout,
  ).toBe(0);
  const imageCourse = join(temporary, "guidance-images");
  await cp(fixture, imageCourse, { recursive: true });
  await writeFile(
    join(imageCourse, "identify-input.md"),
    `${await readFile(join(imageCourse, "identify-input.md"), "utf8")}\n![Hint <tag> & data](https://example.invalid/guidance-hint.png)\n\n![](https://example.invalid/guidance-empty-hint.png)\n\n[Reference](https://example.invalid/guidance-reference)\n\n![unsafe](javascript:alert(1))\n`,
  );
  await writeFile(
    join(imageCourse, "solution.md"),
    `${await readFile(join(imageCourse, "solution.md"), "utf8")}\n![Solution <tag> & data](https://example.invalid/guidance-solution.png)\n\n![   ](https://example.invalid/guidance-empty-solution.png)\n`,
  );
  const imageOutput = join(temporary, "hosted-images");
  const imageBuild = spawnSync(
    process.execPath,
    [
      "src/authoring/build.mjs",
      imageCourse,
      imageOutput,
      join(fixture, "registry.mjs"),
    ],
    { encoding: "utf8" },
  );
  expect(imageBuild.status, imageBuild.stderr || imageBuild.stdout).toBe(0);

  server = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const revision = pathname.startsWith("/revision2/");
    const transition = pathname.startsWith("/transition/");
    const images = pathname.startsWith("/images/");
    const root = revision
      ? revisionOutput
      : transition
        ? transitionOutput
        : images
          ? imageOutput
          : output;
    const relative = revision
      ? pathname.slice("/revision2".length)
      : transition
        ? pathname.slice("/transition".length)
        : images
          ? pathname.slice("/images".length)
          : pathname;
    const filename = resolve(root, `.${relative}`);
    if (!filename.startsWith(`${root}${sep}`)) {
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

async function seedV1Progress(page, holdConnection = false) {
  await page.goto(`${origin}/before-upgrade`);
  await page.evaluate(
    ({ holdConnection, legacySource }) =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open("tutorial-workbench-guidance-course", 1);
        request.onupgradeneeded = () =>
          request.result.createObjectStore("records");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const database = request.result;
          const transaction = database.transaction("records", "readwrite");
          transaction.objectStore("records").put(
            {
              formatVersion: 1,
              courseId: "guidance-course",
              courseRevision: 1,
              blockId: "even-sum",
              exerciseRevision: 1,
              source: legacySource,
              revision: 1,
              alternatives: [
                {
                  source: "recoverable legacy alternative",
                  courseRevision: 1,
                  exerciseRevision: 1,
                  expectedRevision: 0,
                },
              ],
              verification: {
                passed: true,
                source: legacySource,
                exerciseRevision: 1,
                checkRevision: 1,
                executionKey: "synthetic-v1",
                evidence: "legacy-pass",
              },
            },
            ["guidance-course", "even-sum"],
          );
          transaction.onerror = () => reject(transaction.error);
          transaction.oncomplete = () => {
            if (holdConnection) window.oldGuidanceDatabase = database;
            else database.close();
            resolve();
          };
        };
      }),
    { holdConnection, legacySource },
  );
}

async function failFirstGuidanceHintSave(page) {
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    let failed = false;
    IDBObjectStore.prototype.put = function (value, ...args) {
      if (
        this.name === "guidance" &&
        !failed &&
        value?.hintIds?.includes("identify-input")
      ) {
        failed = true;
        throw new DOMException(
          "synthetic guidance save failure",
          "QuotaExceededError",
        );
      }
      return put.call(this, value, ...args);
    };
    window.guidanceFailure = {
      get failed() {
        return failed;
      },
    };
  });
}

test("authored hints and explained solution reveal without editing or checking code", async ({
  page,
}) => {
  const rustRequests = [];
  await page.route("https://play.rust-lang.org/**", (route) => {
    rustRequests.push(route.request());
    return route.abort();
  });
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await expect(exercise.getByRole("textbox")).toContainText(starter);
  await expect(exercise.getByText(/The input is inclusive/)).toBeHidden();
  await expect(exercise.getByText(solution, { exact: true })).toBeHidden();

  await exercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await expect(exercise.getByText(/The input is inclusive/)).toBeVisible();
  await exercise.getByRole("button", { name: /Reveal solution/i }).click();
  await expect(exercise.getByText(solution, { exact: true })).toBeVisible();
  await expect(
    exercise.getByText(/The inclusive range includes zero/),
  ).toBeVisible();
  await expect(exercise.getByRole("textbox")).toContainText(starter);
  await expect(exercise).not.toContainText("Current source verified.");
  expect(await page.evaluate(() => window.unsafeGuidance)).toBeUndefined();
  expect(rustRequests).toHaveLength(0);
});

test("guidance images stay nonfetching and readable before and after explicit Reveal", async ({
  page,
}) => {
  const externalRequests = [];
  await page.route("https://example.invalid/**", (route) => {
    externalRequests.push(route.request().url());
    return route.fulfill({ status: 200, body: "synthetic image" });
  });
  await page.route("https://play.rust-lang.org/**", (route) => {
    externalRequests.push(route.request().url());
    return route.abort();
  });
  await page.goto(`${origin}/images/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await expect(exercise.getByRole("textbox")).toContainText(starter);
  expect(externalRequests).toEqual([]);

  await exercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await expect(
    exercise.getByRole("link", { name: /Hint <tag> & data/ }),
  ).toHaveAttribute("href", "https://example.invalid/guidance-hint.png");
  const emptyHintLink = exercise.locator(
    'a[href="https://example.invalid/guidance-empty-hint.png"]',
  );
  await expect(emptyHintLink).toHaveAccessibleName("Open image");
  await expect(emptyHintLink).toHaveText("Open image");
  await expect(
    exercise.getByRole("link", { name: "Reference" }),
  ).toHaveAttribute("href", "https://example.invalid/guidance-reference");
  expect(externalRequests).toEqual([]);

  await exercise.getByRole("button", { name: /Reveal solution/i }).click();
  await expect(
    exercise.getByRole("link", { name: /Solution <tag> & data/ }),
  ).toHaveAttribute("href", "https://example.invalid/guidance-solution.png");
  const emptySolutionLink = exercise.locator(
    'a[href="https://example.invalid/guidance-empty-solution.png"]',
  );
  await expect(emptySolutionLink).toHaveAccessibleName("Open image");
  await expect(emptySolutionLink).toHaveText("Open image");
  await expect(exercise.locator(".exercise-guidance img")).toHaveCount(0);
  await expect(exercise.locator(".exercise-guidance tag")).toHaveCount(0);
  await expect(
    exercise.locator('.exercise-guidance a[href^="javascript:"]'),
  ).toHaveCount(0);
  expect(externalRequests).toEqual([]);
});

test("two tabs retain the union of viewed guidance in one course backup", async ({
  page,
  context,
}) => {
  const secondTab = await context.newPage();
  const url = `${origin}/index.html#basics/even-sum`;
  await Promise.all([page.goto(url), secondTab.goto(url)]);
  const firstExercise = page.locator("#even-sum");
  const secondExercise = secondTab.locator("#even-sum");

  await firstExercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await secondExercise
    .getByRole("button", { name: /Reveal hint.*Try an edge case/i })
    .click();
  await secondExercise
    .getByRole("button", { name: /Reveal solution/i })
    .click();
  await expect(firstExercise.locator(".guidance-status")).toContainText(
    "saved in this browser",
  );
  await expect(secondExercise.locator(".guidance-status")).toContainText(
    "saved in this browser",
  );

  await Promise.all([page.reload(), secondTab.reload()]);
  await expect(firstExercise.getByText(/The input is inclusive/)).toBeVisible();
  await expect(firstExercise.getByText(/Try.*limit = 0/)).toBeVisible();
  await expect(
    firstExercise.getByText(solution, { exact: true }),
  ).toBeVisible();
  await expect(
    secondExercise.getByText(/The input is inclusive/),
  ).toBeVisible();

  const backup = await downloadCourseBackup(page);
  expect(backup).toMatchObject({
    schemaVersion: 2,
    courseId: "guidance-course",
    reveals: [
      {
        blockId: "even-sum",
        guidanceRevision: 1,
        hintIds: ["identify-input", "try-edge"],
        solutionViewed: true,
      },
    ],
  });
});

test("reader previews and merges a guidance-only v2 backup without losing local or historical reveals", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto(`${origin}/index.html#basics/even-sum`);
  await openCourseRestore(page);
  let exercise = page.locator("#even-sum");
  await exercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await expect(exercise.locator(".guidance-status")).toContainText(
    "saved in this browser",
  );
  const incoming = {
    schemaVersion: 2,
    courseId: "guidance-course",
    courseRevision: 1,
    drafts: [],
    reveals: [
      {
        blockId: "even-sum",
        guidanceRevision: 1,
        hintIds: ["try-edge"],
        solutionViewed: true,
      },
      {
        blockId: "retired-exercise",
        guidanceRevision: 4,
        hintIds: ["historical-hint"],
        solutionViewed: false,
      },
    ],
  };
  await page.getByLabel("Import course backup file").setInputFiles({
    name: "guidance-backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(incoming)),
  });
  const preview = page.getByRole("region", { name: "Backup preview" });
  await expect(preview).toContainText(/guidance|reveal/i);
  await expect(preview).toContainText("retired-exercise");
  await expect(exercise.getByText(/The input is inclusive/)).toBeVisible();
  await expect(exercise.getByText(/Try.*limit = 0/)).toBeHidden();
  const apply = page.getByRole("button", { name: "Apply backup" });
  await apply.focus();
  await expect(apply).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".course-backup-status:not([hidden])")).toContainText(
    /restored/i,
  );
  exercise = page.locator("#even-sum");
  await expect(exercise.getByText(/The input is inclusive/)).toBeVisible();
  await expect(exercise.getByText(/Try.*limit = 0/)).toBeVisible();
  await expect(exercise.getByText(solution, { exact: true })).toBeVisible();
  const exported = await downloadCourseBackup(page);
  expect(exported.reveals).toEqual([
    {
      blockId: "even-sum",
      guidanceRevision: 1,
      hintIds: ["identify-input", "try-edge"],
      solutionViewed: true,
    },
    {
      blockId: "retired-exercise",
      guidanceRevision: 4,
      hintIds: ["historical-hint"],
      solutionViewed: false,
    },
  ]);
});

test("applying a v1 draft backup keeps existing guidance reveals", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto(`${origin}/index.html#basics/even-sum`);
  await openCourseRestore(page);
  let exercise = page.locator("#even-sum");
  await exercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await expect(exercise.locator(".guidance-status")).toContainText(
    "saved in this browser",
  );

  await page.getByLabel("Import course backup file").setInputFiles({
    name: "older-course-backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        courseId: "guidance-course",
        courseRevision: 1,
        drafts: [],
      }),
    ),
  });
  await expect(
    page.getByRole("button", { name: "Apply backup" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Apply backup" }).click();
  await expect(page.locator(".course-backup-status:not([hidden])")).toContainText(
    /restored/i,
  );
  exercise = page.locator("#even-sum");
  await expect(exercise.getByText(/The input is inclusive/)).toBeVisible();

  const exported = await downloadCourseBackup(page);
  expect(exported.reveals).toEqual([
    {
      blockId: "even-sum",
      guidanceRevision: 1,
      hintIds: ["identify-input"],
      solutionViewed: false,
    },
  ]);
});

test("a failed hint save remains recoverable after a later solution save", async ({
  page,
  context,
}) => {
  await failFirstGuidanceHintSave(page);
  const url = `${origin}/index.html#basics/even-sum`;
  await page.goto(url);
  const exercise = page.locator("#even-sum");
  const status = exercise.locator(".guidance-status");
  const hint = exercise.getByRole("button", {
    name: /Reveal hint.*Identify the input/i,
  });
  await hint.click();
  await expect(exercise.getByText(/The input is inclusive/)).toBeVisible();
  await expect(status).toContainText(/could not be saved|not saved/i);
  expect(await page.evaluate(() => window.guidanceFailure.failed)).toBe(true);

  await exercise.getByRole("button", { name: /Reveal solution/i }).click();
  await expect(status).not.toContainText("Saving guidance reveal");
  const secondTab = await context.newPage();
  await secondTab.goto(url);
  const secondExercise = secondTab.locator("#even-sum");
  await expect(
    secondExercise.getByText(solution, { exact: true }),
  ).toBeVisible();
  const hintSaved = await secondExercise
    .getByText(/The input is inclusive/)
    .isVisible();
  if (!hintSaved) {
    await expect(status).toContainText(/unsaved|not saved|could not be saved/i);
  }

  const backup = await downloadCourseBackup(page);
  expect(backup.reveals).toEqual([
    {
      blockId: "even-sum",
      guidanceRevision: 1,
      hintIds: ["identify-input"],
      solutionViewed: true,
    },
  ]);

  if (!hintSaved) {
    await exercise
      .getByRole("button", { name: /Hide hint.*Identify the input/i })
      .click();
    await exercise
      .getByRole("button", { name: /Reveal hint.*Identify the input/i })
      .click();
    await expect(status).toContainText("saved in this browser");
    await secondTab.reload();
    await expect(
      secondExercise.getByText(/The input is inclusive/),
    ).toBeVisible();
  }
});

test("guidance stays viewable and enters a labelled partial recovery when storage cannot open", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", {
      configurable: true,
      value: undefined,
    });
  });
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await exercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await exercise.getByRole("button", { name: /Reveal solution/i }).click();
  await expect(exercise.getByText(/The input is inclusive/)).toBeVisible();
  await expect(exercise.getByText(solution, { exact: true })).toBeVisible();
  await expect(exercise.locator(".guidance-status")).toContainText(
    /not saved|unavailable/i,
  );

  const backup = await downloadCourseBackup(page);
  expect(backup).toMatchObject({
    schemaVersion: 2,
    drafts: [
      {
        blockId: "even-sum",
        source: expect.stringContaining(starter),
      },
    ],
    reveals: [
      {
        blockId: "even-sum",
        guidanceRevision: 1,
        hintIds: ["identify-input"],
        solutionViewed: true,
      },
    ],
  });
  await expect(exercise.getByLabel("Backup status even-sum")).toContainText(
    /current-draft recovery|visible guidance only/i,
  );
});

test("a v1 browser database upgrades without losing draft choices or evidence", async ({
  page,
}) => {
  await seedV1Progress(page);
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await expect(exercise.getByRole("textbox")).toContainText(legacySource);
  await exercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await expect(exercise.locator(".guidance-status")).toContainText(
    "saved in this browser",
  );

  const backup = await downloadCourseBackup(page);
  expect(backup.schemaVersion).toBe(2);
  expect(backup.drafts).toEqual([
    expect.objectContaining({
      blockId: "even-sum",
      source: legacySource,
      alternatives: [
        expect.objectContaining({ source: "recoverable legacy alternative" }),
      ],
      verification: expect.objectContaining({
        source: legacySource,
        evidence: "legacy-pass",
      }),
    }),
  ]);
  expect(backup.reveals).toEqual([
    {
      blockId: "even-sum",
      guidanceRevision: 1,
      hintIds: ["identify-input"],
      solutionViewed: false,
    },
  ]);
});

test("a blocked v1 upgrade gives close-and-reload guidance and closes its late open", async ({
  page,
  context,
}) => {
  const oldTab = await context.newPage();
  await seedV1Progress(oldTab, true);
  await page.addInitScript(() => {
    const close = IDBDatabase.prototype.close;
    window.guidanceClosedUpgrades = 0;
    IDBDatabase.prototype.close = function (...args) {
      if (this.name === "tutorial-workbench-guidance-course") {
        window.guidanceClosedUpgrades += 1;
      }
      return close.apply(this, args);
    };
  });
  await page.goto(`${origin}/index.html#basics/even-sum`);
  await expect(page.locator("body")).toContainText(/close.*tab/i, {
    timeout: 5000,
  });
  await expect(page.locator("body")).toContainText(/reload/i);

  await oldTab.evaluate(() => window.oldGuidanceDatabase.close());
  await page.waitForFunction(() => window.guidanceClosedUpgrades > 0, null, {
    timeout: 3000,
  });
  await page.reload();
  await expect(page.locator("#even-sum").getByRole("textbox")).toContainText(
    legacySource,
  );
});

test("a version change warns the open reader and keeps current work recoverable", async ({
  page,
  context,
}) => {
  const url = `${origin}/index.html#basics/even-sum`;
  await page.goto(url);
  const exercise = page.locator("#even-sum");
  await exercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await expect(exercise.locator(".guidance-status")).toContainText(
    "saved in this browser",
  );

  const upgrader = await context.newPage();
  await upgrader.goto(`${origin}/before-upgrade`);
  await upgrader.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open("tutorial-workbench-guidance-course", 3);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          request.result.close();
          resolve();
        };
      }),
  );
  await expect(page.locator("body")).toContainText(
    /storage.*(?:changed|updated)|reload.*reader/i,
  );

  const unsavedSource = "pub fn sum_even(limit: u32) -> u32 { limit + 9 }";
  await exercise.getByRole("textbox").fill(unsavedSource);
  await exercise
    .getByRole("button", { name: /Reveal hint.*Try an edge case/i })
    .click();
  await expect(exercise.getByText(/Try.*limit = 0/)).toBeVisible();
  const backup = await downloadCourseBackup(page);
  expect(backup.drafts).toEqual([
    expect.objectContaining({ source: unsavedSource }),
  ]);
  expect(backup.reveals).toEqual([
    {
      blockId: "even-sum",
      guidanceRevision: 1,
      hintIds: ["identify-input", "try-edge"],
      solutionViewed: false,
    },
  ]);
  await expect(exercise.getByLabel("Backup status even-sum")).toContainText(
    /current-draft recovery|visible guidance only/i,
  );
});

test("viewing guidance preserves verified code and undo while a guidance revision starts fresh", async ({
  page,
}) => {
  const requests = [];
  await page.route("https://play.rust-lang.org/**", async (route) => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(successfulCheck()),
    });
  });
  await page.goto(`${origin}/index.html#basics/even-sum`);
  let exercise = page.locator("#even-sum");
  let editor = exercise.getByRole("textbox");
  await editor.fill(solution);
  await exercise.getByRole("button", { name: "Check even-sum" }).click();
  await expect(exercise).toContainText("Current source verified.");
  await expect(exercise.getByLabel("Save status even-sum")).toContainText(
    "Saved in this browser",
  );
  expect(requests).toHaveLength(1);

  await exercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await exercise.getByRole("button", { name: /Reveal solution/i }).click();
  await expect(exercise.locator(".guidance-status")).toContainText(
    "saved in this browser",
  );
  await expect(exercise).toContainText("Current source verified.");
  expect(await editorText(editor)).toBe(solution);
  expect(requests).toHaveLength(1);

  await page.goto(`${origin}/revision2/index.html#basics/even-sum`);
  exercise = page.locator("#even-sum");
  editor = exercise.getByRole("textbox");
  await expect(editor).toContainText(solution);
  await expect(exercise).toContainText("Current source verified.");
  await expect(exercise.getByText(/The input is inclusive/)).toBeHidden();
  expect(requests).toHaveLength(1);

  await exercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await expect(exercise.locator(".guidance-status")).toContainText(
    "saved in this browser",
  );
  const backup = await downloadCourseBackup(page);
  expect(backup.reveals).toEqual([
    {
      blockId: "even-sum",
      guidanceRevision: 1,
      hintIds: ["identify-input"],
      solutionViewed: true,
    },
    {
      blockId: "even-sum",
      guidanceRevision: 2,
      hintIds: ["identify-input"],
      solutionViewed: false,
    },
  ]);

  await editor.focus();
  await page.keyboard.insertText(" changed");
  await expect.poll(() => editorText(editor)).not.toBe(solution);
  expect(await editorText(editor)).toContain(" changed");
  await exercise.getByRole("button", { name: /Reveal solution/i }).click();
  await editor.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => editorText(editor)).toBe(solution);
  expect(requests).toHaveLength(1);
});

test("malformed v2 guidance backup is rejected before changing draft or reveals", async ({
  page,
}) => {
  await page.goto(`${origin}/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  const localSource = "pub fn sum_even(limit: u32) -> u32 { limit + 14 }";
  await exercise.getByRole("textbox").fill(localSource);
  await expect(exercise.getByLabel("Save status even-sum")).toContainText(
    "Saved in this browser",
  );
  await exercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await expect(exercise.locator(".guidance-status")).toContainText(
    "saved in this browser",
  );

  await page.getByLabel("Import course backup file").setInputFiles({
    name: "invalid-guidance-backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        courseId: "guidance-course",
        courseRevision: 1,
        drafts: [
          {
            blockId: "even-sum",
            courseRevision: 1,
            exerciseRevision: 1,
            source: "incoming source",
            revision: 1,
            alternatives: [],
          },
        ],
        reveals: [
          {
            blockId: "even-sum",
            guidanceRevision: 1,
            hintIds: ["try-edge", "try-edge"],
            solutionViewed: true,
          },
        ],
      }),
    ),
  });
  await expect(page.locator(".course-backup-status:not([hidden])")).toContainText(
    /invalid|not a valid/i,
  );
  await expect(page.getByRole("button", { name: "Apply backup" })).toBeHidden();
  await expect(exercise.getByRole("textbox")).toContainText(localSource);

  const backup = await downloadCourseBackup(page);
  expect(
    backup.drafts.find((draft) => draft.blockId === "even-sum").source,
  ).toBe(localSource);
  expect(backup.reveals).toEqual([
    {
      blockId: "even-sum",
      guidanceRevision: 1,
      hintIds: ["identify-input"],
      solutionViewed: false,
    },
  ]);
});

test("a delayed initial guidance load cannot erase a reveal made in the meantime", async ({
  page,
}) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem("guidance-load-held") === "1") return;
    sessionStorage.setItem("guidance-load-held", "1");
    const transaction = IDBDatabase.prototype.transaction;
    const hold = { armed: true, held: false, release: null };
    IDBDatabase.prototype.transaction = function (...args) {
      const active = transaction.apply(this, args);
      if (!hold.armed || args[0] !== "guidance" || args[1] !== "readonly") {
        return active;
      }
      hold.armed = false;
      return new Proxy(active, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
        set(target, key, value) {
          if (key === "oncomplete") {
            target.oncomplete = (event) => {
              hold.held = true;
              hold.release = () => value(event);
            };
            return true;
          }
          return Reflect.set(target, key, value, target);
        },
      });
    };
    window.guidanceLoadHold = hold;
  });
  await page.goto(`${origin}/index.html#basics/even-sum`);
  await page.waitForFunction(() => window.guidanceLoadHold.held);
  const exercise = page.locator("#even-sum");
  await exercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await expect(exercise.locator(".guidance-status")).toContainText(
    "saved in this browser",
  );
  await page.evaluate(() => window.guidanceLoadHold.release());
  await expect(exercise.getByText(/The input is inclusive/)).toBeVisible();
  await page.reload();
  await expect(exercise.getByText(/The input is inclusive/)).toBeVisible();
});

test("chapter navigation retains a failed reveal for return and another block's backup", async ({
  page,
}) => {
  await failFirstGuidanceHintSave(page);
  await page.goto(`${origin}/transition/index.html#basics/even-sum`);
  let exercise = page.locator("#even-sum");
  await exercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await expect(exercise.locator(".guidance-status")).toContainText(
    /not saved|could not be saved/i,
  );
  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#practice\/other-sum$/);
  const otherExercise = page.locator("#other-sum");
  await expect(otherExercise.getByRole("textbox")).toBeVisible();

  const backup = await downloadCourseBackup(page);
  expect(backup.reveals).toEqual([
    {
      blockId: "even-sum",
      guidanceRevision: 1,
      hintIds: ["identify-input"],
      solutionViewed: false,
    },
  ]);

  await clickChapter(page, "Basics");
  await expect(page).toHaveURL(/#basics\/even-sum$/);
  exercise = page.locator("#even-sum");
  await expect(exercise.getByText(/The input is inclusive/)).toBeVisible();
});

test("backup Apply remount retains an unsaved reveal and exposes it for recovery", async ({
  page,
}) => {
  await failFirstGuidanceHintSave(page);
  await page.goto(`${origin}/index.html#basics/even-sum`);
  let exercise = page.locator("#even-sum");
  await exercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await expect(exercise.locator(".guidance-status")).toContainText(
    /not saved|could not be saved/i,
  );
  await page.getByLabel("Import course backup file").setInputFiles({
    name: "older-backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        courseId: "guidance-course",
        courseRevision: 1,
        drafts: [],
      }),
    ),
  });
  await expect(
    page.getByRole("button", { name: "Apply backup" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Apply backup" }).click();
  await expect(page.locator(".course-backup-status:not([hidden])")).toContainText(
    /restored/i,
  );
  exercise = page.locator("#even-sum");
  await expect(exercise.getByText(/The input is inclusive/)).toBeVisible();

  const backup = await downloadCourseBackup(page);
  expect(backup.reveals).toEqual([
    {
      blockId: "even-sum",
      guidanceRevision: 1,
      hintIds: ["identify-input"],
      solutionViewed: false,
    },
  ]);
});

test("late save completion after chapter remount keeps a newer reveal union", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const transaction = IDBDatabase.prototype.transaction;
    const hold = { armed: true, completed: false, release: null };
    IDBDatabase.prototype.transaction = function (...args) {
      const active = transaction.apply(this, args);
      if (!hold.armed || args[0] !== "guidance" || args[1] !== "readwrite") {
        return active;
      }
      hold.armed = false;
      return new Proxy(active, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
        set(target, key, value) {
          if (key === "oncomplete") {
            target.oncomplete = (event) => {
              hold.completed = true;
              hold.release = () => value(event);
            };
            return true;
          }
          return Reflect.set(target, key, value, target);
        },
      });
    };
    window.guidanceSaveHold = hold;
  });

  await page.goto(`${origin}/transition/index.html#basics/even-sum`);
  let exercise = page.locator("#even-sum");
  await exercise
    .getByRole("button", { name: /Reveal hint.*Identify the input/i })
    .click();
  await page.waitForFunction(() => window.guidanceSaveHold.completed);
  await expect(exercise.locator(".guidance-status")).toContainText(
    "Saving guidance reveals",
  );
  await page.evaluate(() => {
    const node = document.querySelector("#even-sum .guidance-status");
    window.guidanceOldStatus = { node, text: node.textContent };
  });
  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#practice\/other-sum$/);
  await clickChapter(page, "Basics");
  await expect(page).toHaveURL(/#basics\/even-sum$/);
  exercise = page.locator("#even-sum");
  await expect(exercise.getByText(/The input is inclusive/)).toBeVisible();
  await exercise.getByRole("button", { name: /Reveal solution/i }).click();
  await expect(exercise.locator(".guidance-status")).toContainText(
    "saved in this browser",
  );
  await page.evaluate(() => window.guidanceSaveHold.release());

  const backup = await downloadCourseBackup(page);
  expect(backup.reveals).toEqual([
    {
      blockId: "even-sum",
      guidanceRevision: 1,
      hintIds: ["identify-input"],
      solutionViewed: true,
    },
  ]);
  const oldView = await page.evaluate(() => ({
    attached: document.contains(window.guidanceOldStatus.node),
    text: window.guidanceOldStatus.node.textContent,
    before: window.guidanceOldStatus.text,
  }));
  expect(oldView).toMatchObject({ attached: false, text: oldView.before });
});
