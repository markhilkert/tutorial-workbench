import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { expect, test } from "playwright/test";
import {
  clickChapter,
  openCourseMenu,
} from "./reader-test-helpers.mjs";

const fixture = resolve("tests/fixtures/hosted-mixed");
const names = ["zero", "one", "six", "seven", "thousand"];
const goodSource =
  "pub fn sum_even(limit: u32) -> u32 { (0..=limit).filter(|n| n % 2 == 0).sum() }";
let temporary;
let server;
let origin;

function serviceResult(failed = []) {
  const passed = names.length - failed.length;
  return {
    success: failed.length === 0,
    exitDetail: `exit code: ${failed.length ? 101 : 0}`,
    stdout: [
      "running 5 tests",
      ...names.map(
        (name) =>
          `test checks::${name} ... ${failed.includes(name) ? "FAILED" : "ok"}`,
      ),
      "",
      `test result: ${failed.length ? "FAILED" : "ok"}. ${passed} passed; ${failed.length} failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s`,
      "",
      "running 0 tests",
      "",
      "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
    ].join("\n"),
    stderr: failed.length ? "failed test output" : "",
  };
}

async function holdCourseBackupExport(page) {
  await page.addInitScript(() => {
    const heldTransactions = new WeakSet();
    const originalTransaction = IDBDatabase.prototype.transaction;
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
      const names = Array.isArray(args[0]) ? args[0] : [args[0]];
      if (
        !control.used &&
        args[1] === "readonly" &&
        names.includes("records") &&
        names.includes("guidance")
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
    window.courseBackupExportHold = control;
  });
}

test.beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), "hosted-mixed-browser-"));
  const secondCourse = join(temporary, "course-v2");
  await cp(fixture, secondCourse, { recursive: true });
  const harnessPath = join(secondCourse, "even-sum-tests.rs");
  await writeFile(
    harnessPath,
    `${await readFile(harnessPath, "utf8")}\n// Changed trusted harness configuration.\n`,
  );
  const reorderedCourse = join(temporary, "course-reordered");
  const checkOnlyCourse = join(temporary, "course-check-only");
  const editionCourse = join(temporary, "course-edition");
  const revisionCourse = join(temporary, "course-revision");
  for (const courseRoot of [reorderedCourse, checkOnlyCourse, editionCourse, revisionCourse]) {
    await cp(fixture, courseRoot, { recursive: true });
  }
  for (const [courseRoot, change] of [
    [reorderedCourse, (course) => course.chapters.reverse()],
    [
      checkOnlyCourse,
      (course) => {
        course.chapters[0].blocks[1].runtimeOptions.run = false;
      },
    ],
    [
      editionCourse,
      (course) => {
        course.chapters[0].blocks[1].runtimeOptions.edition = "2021";
      },
    ],
    [
      revisionCourse,
      (course) => {
        course.chapters[0].blocks[1].runtimeOptions.edition = "2021";
        course.chapters[0].blocks[1].checkRevision = 2;
      },
    ],
  ]) {
    const manifestPath = join(courseRoot, "course.json");
    const course = JSON.parse(await readFile(manifestPath, "utf8"));
    change(course);
    await writeFile(manifestPath, JSON.stringify(course));
  }

  for (const [version, courseRoot] of [
    ["v1", fixture],
    ["v2", secondCourse],
    ["reordered", reorderedCourse],
    ["check-only", checkOnlyCourse],
    ["edition", editionCourse],
    ["revision", revisionCourse],
  ]) {
    const result = spawnSync(
      process.execPath,
      [
        "src/authoring/build.mjs",
        courseRoot,
        join(temporary, version),
        join(fixture, "registry.mjs"),
      ],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr || result.stdout).toBe(0);
  }

  server = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const filename = resolve(temporary, `.${pathname}`);
    if (!filename.startsWith(`${temporary}${sep}`)) {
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
  await new Promise((resolveReady) =>
    server.listen(0, "127.0.0.1", resolveReady),
  );
  origin = `http://127.0.0.1:${server.address().port}`;
});

test.afterAll(async () => {
  if (server) await new Promise((resolveClosed) => server.close(resolveClosed));
  if (temporary) await rm(temporary, { recursive: true, force: true });
});

test("course backup includes edits made while export waits and queues chapter navigation", async ({
  page,
}) => {
  await holdCourseBackupExport(page);
  await page.goto(`${origin}/v1/index.html#basics/even-sum`);
  const downloadPromise = page.waitForEvent("download");
  await openCourseMenu(page);
  await page.getByRole("button", { name: "Back up course" }).click();
  await page.waitForFunction(
    () => window.courseBackupExportHold?.paused === true,
  );

  const rustSource = "pub fn sum_even(limit: u32) -> u32 { limit }";
  const sqlSource = "SELECT 'edited while the course backup waited'";
  await page.locator("#even-sum").getByRole("textbox").fill(rustSource);
  await page.locator("#lab-one").getByRole("textbox").fill(sqlSource);
  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#basics\/even-sum$/);
  await page.evaluate(() => window.courseBackupExportHold.release());

  const download = await downloadPromise;
  const backup = JSON.parse(await readFile(await download.path(), "utf8"));
  expect(backup.drafts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ blockId: "even-sum", source: rustSource }),
      expect.objectContaining({ blockId: "lab-one", source: sqlSource }),
    ]),
  );
  await expect(page).toHaveURL(/#practice\/next$/);
});

test("hosted reader exposes bundled third-party and module license notices", async ({
  page,
}) => {
  await page.goto(`${origin}/v1/index.html`);
  await openCourseMenu(page);
  await expect(page.getByRole("button", { name: "Back up course" })).toBeVisible();
  await page.getByRole("button", { name: "Licenses" }).click();
  const dialog = page.getByRole("dialog", { name: "Licenses" });
  await expect(dialog).toContainText("Pagecraft contributors");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: "Course" })).toBeFocused();

  const footerLink = page.locator(".chapter-licenses-link");
  await footerLink.click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Pagecraft contributors");
  await page.getByRole("button", { name: "Close licenses" }).click();
  await expect(dialog).toBeHidden();
  await expect(footerLink).toBeFocused();
});

test("authored Rust exercise verifies only matching source and harness configuration", async ({
  page,
}) => {
  const requests = [];
  await page.route("https://play.rust-lang.org/**", async (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    const failed = body.code.includes("{ limit }") ? ["six"] : [];
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(serviceResult(failed)),
    });
  });

  await page.goto(`${origin}/v1/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await expect(exercise.getByRole("textbox")).toContainText("{ limit }");
  await expect(
    exercise.getByRole("button", { name: "Check even-sum" }),
  ).toBeVisible();
  await expect(page.getByText(/source.*Rust Playground/i)).toBeVisible();
  expect(requests).toHaveLength(0);

  await exercise.getByRole("button", { name: "Check even-sum" }).click();
  await expect(exercise).not.toContainText("Current source verified.");
  await expect(exercise).toContainText("test checks::six ... FAILED");

  await exercise.getByRole("textbox").fill(goodSource);
  await exercise.getByRole("button", { name: "Check even-sum" }).click();
  await expect(exercise).toContainText("Current source verified.");
  expect(requests.at(-1).tests).toBe(true);
  expect(requests.at(-1).code).toContain(goodSource);
  expect(requests.at(-1).code).toContain("assert_eq!(sum_even(1000), 250500)");

  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#practice\/next$/);
  await page.goto(`${origin}/v2/index.html#basics/even-sum`);
  await expect(exercise.getByRole("textbox")).toContainText(goodSource);
  await expect(exercise).not.toContainText("Current source verified.");
  await exercise.getByRole("button", { name: "Check even-sum" }).click();
  await expect(exercise).toContainText("Current source verified.");
});

test("hosted Rust example offers Run without Check configuration", async ({
  page,
}) => {
  const courseRoot = join(temporary, "run-only-course");
  const output = join(temporary, "run-only");
  await cp(fixture, courseRoot, { recursive: true });
  await writeFile(
    join(courseRoot, "hello.rs"),
    'fn main() { println!("hello"); }',
  );
  const manifestPath = join(courseRoot, "course.json");
  const course = JSON.parse(await readFile(manifestPath, "utf8"));
  course.chapters[0].blocks.splice(1, 0, {
    id: "hello-rust",
    title: "Run a Rust example",
    kind: "example",
    language: "rust",
    runtime: "rust-playground",
    source: "hello.rs",
    runtimeOptions: { edition: "2024" },
  });
  await writeFile(manifestPath, JSON.stringify(course));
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

  const requests = [];
  await page.route("https://play.rust-lang.org/**", async (route) => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        exitDetail: "exit code: 0",
        stdout: "hello\n",
        stderr: "",
      }),
    });
  });
  await page.goto(`${origin}/run-only/index.html#basics/hello-rust`);
  const example = page.locator("#hello-rust");
  await expect(
    example.getByRole("heading", { name: "Run a Rust example" }),
  ).toBeVisible();
  await expect(example.getByRole("button", { name: /Run/ })).toBeVisible();
  await expect(example.getByRole("button", { name: /Check/ })).toHaveCount(0);
  expect(requests).toHaveLength(0);
  await example.getByRole("button", { name: /Run/ }).click();
  await expect(example).toContainText("hello");
  expect(requests.at(-1).tests).toBe(false);
});

test("a runtime with Check cannot mount a block built without Check intent", async ({
  page,
}) => {
  const course = JSON.parse(
    await readFile(join(temporary, "v1", "course.json"), "utf8"),
  );
  delete course.chapters[0].blocks[1].checkRevision;
  await page.route("**/course.json", (route) =>
    route.fulfill({ json: course }),
  );

  await page.goto(`${origin}/v1/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await expect(exercise).toContainText(/Check/i);
  await expect(exercise.getByRole("textbox")).toHaveCount(0);
});

test("changing a module title keeps its stable link and saved draft", async ({
  page,
}) => {
  const source = "pub fn sum_even(limit: u32) -> u32 { limit + 1 }";
  await page.goto(`${origin}/v1/index.html#basics/even-sum`);
  await page.locator("#even-sum").getByRole("textbox").fill(source);
  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#practice\/next$/);

  const courseRoot = join(temporary, "title-only-course");
  const output = join(temporary, "title-only");
  await cp(fixture, courseRoot, { recursive: true });
  const manifestPath = join(courseRoot, "course.json");
  const course = JSON.parse(await readFile(manifestPath, "utf8"));
  course.chapters[0].blocks[1].title = "Add the even numbers";
  await writeFile(manifestPath, JSON.stringify(course));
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

  await page.goto(`${origin}/title-only/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await expect(
    exercise.getByRole("heading", { name: "Add the even numbers" }),
  ).toBeVisible();
  await expect(exercise.getByRole("textbox")).toContainText(source);
  await expect(page).toHaveURL(/#basics\/even-sum$/);
});

test("a late Rust Check cannot verify a remounted chapter", async ({
  page,
}) => {
  let releaseCheck;
  const checkStarted = new Promise((resolveStarted) => {
    releaseCheck = resolveStarted;
  });
  await page.route("https://play.rust-lang.org/**", (route) => {
    releaseCheck(route);
  });

  await page.goto(`${origin}/v1/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await expect(exercise.getByRole("textbox")).toBeVisible();
  await exercise.getByRole("textbox").fill(goodSource);
  await exercise.getByRole("button", { name: "Check even-sum" }).click();
  const heldRoute = await checkStarted;

  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#practice\/next$/);
  await clickChapter(page, "Basics");
  await expect(exercise.getByRole("textbox")).toContainText(goodSource);
  const delivered = page.waitForResponse("https://play.rust-lang.org/**");
  await heldRoute.fulfill({
    contentType: "application/json",
    body: JSON.stringify(serviceResult()),
  });
  await delivered;
  await page.evaluate(
    () =>
      new Promise((resolveFrame) =>
        requestAnimationFrame(() => requestAnimationFrame(resolveFrame)),
      ),
  );
  await expect(exercise).not.toContainText("Current source verified.");
  await expect(exercise).not.toContainText("test result: ok");
});

test("stable links retain compatible proof while edition and Check revision changes invalidate it", async ({
  page,
}) => {
  const requests = [];
  await page.route("https://play.rust-lang.org/**", async (route) => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(serviceResult()),
    });
  });

  await page.goto(`${origin}/v1/index.html#basics/even-sum`);
  const exercise = page.locator("#even-sum");
  await exercise.getByRole("textbox").fill(goodSource);
  await exercise.getByRole("button", { name: "Check even-sum" }).click();
  await expect(exercise).toContainText("Current source verified.");
  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#practice\/next$/);

  await page.goto(`${origin}/reordered/index.html#basics/even-sum`);
  await expect(page.getByRole("heading", { name: "Basics" })).toBeVisible();
  await expect(exercise.getByRole("textbox")).toContainText(goodSource);
  await expect(exercise).toContainText("Current source verified.");

  const requestCountBeforeActionChange = requests.length;
  await page.goto(`${origin}/check-only/index.html#basics/even-sum`);
  await expect(exercise.getByRole("textbox")).toContainText(goodSource);
  await expect(exercise.getByRole("button", { name: "Run even-sum" })).toHaveCount(0);
  await expect(exercise.getByRole("button", { name: "Check even-sum" })).toBeVisible();
  await expect(exercise).toContainText("Current source verified.");
  expect(requests).toHaveLength(requestCountBeforeActionChange);

  await page.goto(`${origin}/edition/index.html#basics/even-sum`);
  await expect(exercise.getByRole("textbox")).toContainText(goodSource);
  await expect(exercise).not.toContainText("Current source verified.");
  await exercise.getByRole("button", { name: "Check even-sum" }).click();
  await expect(exercise).toContainText("Current source verified.");
  expect(requests.at(-1).edition).toBe("2021");
  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#practice\/next$/);

  await page.goto(`${origin}/revision/index.html#basics/even-sum`);
  await expect(exercise.getByRole("textbox")).toContainText(goodSource);
  await expect(exercise).not.toContainText("Current source verified.");
});
