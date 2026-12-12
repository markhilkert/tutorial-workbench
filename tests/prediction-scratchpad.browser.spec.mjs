import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { expect, test } from "playwright/test";
import { clickChapter, downloadCourseBackup } from "./reader-test-helpers.mjs";

const fixture = resolve("tests/fixtures/hosted-mixed");
let temporary;
let server;
let origin;

async function makeCourse(id, outputName) {
  const courseRoot = join(temporary, `${outputName}-source`);
  const output = join(temporary, outputName);
  await cp(fixture, courseRoot, { recursive: true });
  const manifestPath = join(courseRoot, "course.json");
  const course = JSON.parse(await readFile(manifestPath, "utf8"));
  course.formatVersion = 3;
  course.id = id;
  course.chapters[0].blocks.splice(1, 0, {
    id: "guess-result",
    kind: "prediction",
    title: "Write a prediction",
    prompt: "prediction.md",
    activity: "even-sum",
  });
  await writeFile(manifestPath, JSON.stringify(course));
  await writeFile(
    join(courseRoot, "prediction.md"),
    "Predict the result before running the example.",
  );
  const result = spawnSync(
    process.execPath,
    [
      "src/authoring/build.mjs",
      courseRoot,
      output,
      join(fixture, "registry.mjs"),
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr || result.stdout).toBe(0);
  return outputName;
}

test.beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), "prediction-scratchpad-"));
  await makeCourse("prediction-course-a", "course-a");
  await makeCourse("prediction-course-b", "course-b");
  server = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const filename = resolve(temporary, `.${pathname}`);
    if (!filename.startsWith(`${temporary}${sep}`)) {
      response.writeHead(404).end("not found");
      return;
    }
    try {
      const body = await readFile(filename);
      response
        .writeHead(200, {
          "content-type":
            {
              ".html": "text/html",
              ".js": "text/javascript",
              ".css": "text/css",
              ".json": "application/json",
              ".wasm": "application/wasm",
            }[extname(filename)] ?? "application/octet-stream",
        })
        .end(body);
    } catch {
      response.writeHead(404).end("not found");
    }
  });
  await new Promise((resolveReady) =>
    server.listen(0, "127.0.0.1", resolveReady),
  );
  origin = `http://127.0.0.1:${server.address().port}`;
});

test.afterAll(async () => {
  if (server) await new Promise((resolveClosed) => server.close(resolveClosed));
  if (temporary) await rm(temporary, { recursive: true, force: true });
});

test("prediction text persists, appears beside its activity, and stays course scoped", async ({
  page,
}) => {
  const runtimeRequests = [];
  await page.route("https://play.rust-lang.org/**", async (route) => {
    runtimeRequests.push(route.request().url());
    await route.abort();
  });

  await page.goto(`${origin}/course-a/index.html#basics/guess-result`);
  const prediction = page.locator(".prediction-block");
  const input = prediction.getByRole("textbox", { name: "Your prediction" });
  await expect(input).toBeVisible();
  const text = "first line\nsecond line with 42";
  await input.fill(text);
  await expect(prediction.locator(".prediction-status")).toContainText(
    /saved/i,
  );

  const activity = page.locator("#even-sum");
  await expect(activity.locator(".prediction-reminder-text")).toHaveText(text);
  await expect(activity.getByRole("button", { name: /Run/ })).toBeVisible();
  expect(runtimeRequests).toEqual([]);

  const backup = await downloadCourseBackup(page);
  expect(backup.drafts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ blockId: "guess-result", source: text }),
    ]),
  );

  await page.reload();
  await expect(
    page
      .locator(".prediction-block")
      .getByRole("textbox", { name: "Your prediction" }),
  ).toHaveValue(text);
  await clickChapter(page, "Practice");
  await clickChapter(page, "Basics");
  await expect(
    page
      .locator(".prediction-block")
      .getByRole("textbox", { name: "Your prediction" }),
  ).toHaveValue(text);

  await page.goto(`${origin}/course-b/index.html#basics/guess-result`);
  await expect(
    page
      .locator(".prediction-block")
      .getByRole("textbox", { name: "Your prediction" }),
  ).toHaveValue("");
});

test("prediction backups restore into the remounted scratchpad", async ({
  page,
}) => {
  await page.goto(`${origin}/course-a/index.html#basics/guess-result`);
  const prediction = page.locator(".prediction-block");
  const input = prediction.getByRole("textbox", { name: "Your prediction" });
  const backedUpText = "expected output\nsecond line";
  await input.fill(backedUpText);
  await expect(prediction.locator(".prediction-status")).toContainText(
    /saved/i,
  );
  const backup = await downloadCourseBackup(page);
  expect(backup.drafts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        blockId: "guess-result",
        source: backedUpText,
      }),
    ]),
  );

  await input.fill("new local guess");
  await expect(prediction.locator(".prediction-status")).toContainText(
    /saved/i,
  );
  await page.getByRole("button", { name: "Course", exact: true }).click();
  const restoreDetails = page.locator("details.course-backup");
  await restoreDetails.locator(":scope > summary").click();
  await page.getByLabel("Import course backup file").setInputFiles({
    name: "prediction-backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await expect(
    page.getByRole("button", { name: "Apply backup", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Apply backup", exact: true }).click();
  const restoreStatus = page.locator("#course-menu-panel .course-backup-status");
  await expect(restoreStatus).toContainText(/progress changed after preview/i);
  await page.getByRole("button", { name: "Apply backup", exact: true }).click();
  await expect(restoreStatus).toContainText(/Backup restored/i);
  await expect(page.locator(".prediction-status")).toContainText(/loaded/i);
  await expect(
    page
      .locator(".prediction-block")
      .getByRole("textbox", { name: "Your prediction" }),
  ).toHaveValue(backedUpText);
  await expect(page.locator(".prediction-versions-summary")).toContainText(
    "Other saved versions",
  );
});

test("cross-chapter navigation waits for a pending prediction save", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const heldTransactions = new WeakSet();
    const originalTransaction = IDBDatabase.prototype.transaction;
    const control = {
      paused: false,
      used: false,
      completion: null,
      release() {
        this.paused = false;
        this.completion?.();
        this.completion = null;
      },
    };
    IDBDatabase.prototype.transaction = function (...args) {
      const transaction = originalTransaction.apply(this, args);
      const names = Array.isArray(args[0]) ? args[0] : [args[0]];
      if (
        !control.used &&
        args[1] === "readwrite" &&
        names.includes("records")
      ) {
        heldTransactions.add(transaction);
        control.used = true;
      }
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
    window.predictionSaveHold = control;
  });

  await page.goto(`${origin}/course-a/index.html#basics/guess-result`);
  const input = page
    .locator(".prediction-block")
    .getByRole("textbox", { name: "Your prediction" });
  const text = "saved after navigation";
  await input.fill(text);
  await page.waitForFunction(() => window.predictionSaveHold?.paused === true);
  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#basics\/guess-result$/);

  await page.evaluate(() => window.predictionSaveHold.release());
  await expect(page).toHaveURL(/#practice\/next$/);
  await clickChapter(page, "Basics");
  await expect(
    page
      .locator(".prediction-block")
      .getByRole("textbox", { name: "Your prediction" }),
  ).toHaveValue(text);
});

test("a conflicted prediction edit stays mounted and enters the course backup before departure", async ({
  page,
  context,
}) => {
  const otherTab = await context.newPage();
  try {
    await page.goto(`${origin}/course-a/index.html#basics/guess-result`);
    await otherTab.goto(`${origin}/course-a/index.html#basics/guess-result`);
    const first = page
      .locator(".prediction-block")
      .getByRole("textbox", { name: "Your prediction" });
    const competing = otherTab.locator(".prediction-block");
    const second = competing.getByRole("textbox", {
      name: "Your prediction",
    });
    await expect(first).toBeEnabled();
    await expect(second).toBeEnabled();

    await first.fill("saved in tab A");
    await expect(page.locator(".prediction-status")).toContainText(/saved/i);
    await second.fill("competing version in tab B");
    await expect(competing.locator(".prediction-status")).toContainText(
      /saved alternative/i,
    );
    const latest = "new unsaved version in tab B";
    await second.fill(latest);
    await expect(competing.locator(".prediction-status")).toContainText(
      /not saved yet/i,
    );

    await clickChapter(otherTab, "Practice");
    await expect(otherTab).toHaveURL(/#basics\/guess-result$/);
    await expect(otherTab.locator(".departure-notice")).toBeVisible();
    await expect(second).toHaveValue(latest);
    const backup = await downloadCourseBackup(otherTab);
    expect(backup.drafts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ blockId: "guess-result", source: latest }),
      ]),
    );
    await expect(second).toHaveValue(latest);

    await otherTab
      .getByRole("button", { name: "Leave without saving" })
      .click();
    await expect(otherTab).toHaveURL(/#practice\/next$/);
  } finally {
    await otherTab.close();
  }
});

test("a failed prediction write blocks departure until the learner retries", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const originalPut = IDBObjectStore.prototype.put;
    const control = { failWrites: false };
    IDBObjectStore.prototype.put = function (value, key) {
      if (
        control.failWrites &&
        this.name === "records" &&
        Array.isArray(key) &&
        key[1] === "guess-result"
      ) {
        throw new DOMException("Synthetic quota failure", "QuotaExceededError");
      }
      return originalPut.call(this, value, key);
    };
    window.predictionWriteFailure = control;
  });
  await page.goto(`${origin}/course-a/index.html#basics/guess-result`);
  const prediction = page.locator(".prediction-block");
  const input = prediction.getByRole("textbox", { name: "Your prediction" });
  await expect(input).toBeEnabled();
  await page.evaluate(() => {
    window.predictionWriteFailure.failWrites = true;
  });
  const unsaved = "guess after failed write";
  await input.fill(unsaved);
  await expect(prediction.locator(".prediction-status")).toContainText(
    /could not be saved/i,
  );

  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#basics\/guess-result$/);
  await expect(page.locator(".departure-notice")).toBeVisible();
  const backup = await downloadCourseBackup(page);
  expect(backup.drafts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ blockId: "guess-result", source: unsaved }),
    ]),
  );
  await expect(input).toHaveValue(unsaved);

  await page.evaluate(() => {
    window.predictionWriteFailure.failWrites = false;
  });
  await input.fill(`${unsaved} and retried`);
  await expect(prediction.locator(".prediction-status")).toContainText(
    /saved in this browser/i,
  );
  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#practice\/next$/);
  await clickChapter(page, "Basics");
  await expect(
    page
      .locator(".prediction-block")
      .getByRole("textbox", { name: "Your prediction" }),
  ).toHaveValue(`${unsaved} and retried`);
});
