import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { expect, test } from "playwright/test";
import {
  clickChapter,
  downloadCourseBackup,
} from "./reader-test-helpers.mjs";

const courseRoot = resolve("tests/fixtures/hosted-modules");
let outputDirectory;
let server;
let origin;

async function holdDraftTransaction(page, { operation, blockId, source }) {
  await page.addInitScript(
    ({ operation, blockId, source }) => {
      const heldTransactions = new WeakSet();
      const originalTransaction = IDBDatabase.prototype.transaction;
      const originalOperation = IDBObjectStore.prototype[operation];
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
      IDBObjectStore.prototype[operation] = function (value, ...args) {
        const matches =
          operation === "get"
            ? Array.isArray(value) && value[1] === blockId
            : value?.blockId === blockId && value.source === source;
        if (!control.used && matches) {
          control.used = true;
          heldTransactions.add(this.transaction);
        }
        return originalOperation.call(this, value, ...args);
      };
      window.readerHold = control;
    },
    { operation, blockId, source },
  );
}

test.beforeAll(async () => {
  outputDirectory = await mkdtemp(join(tmpdir(), "hosted-modules-browser-"));
  const result = spawnSync(
    process.execPath,
    [
      "src/authoring/build.mjs",
      courseRoot,
      outputDirectory,
      join(courseRoot, "registry.mjs"),
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr || result.stdout).toBe(0);

  server = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const filename = resolve(
      outputDirectory,
      `.${pathname === "/" ? "/index.html" : pathname}`,
    );
    if (!filename.startsWith(`${outputDirectory}${sep}`)) {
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
  if (outputDirectory)
    await rm(outputDirectory, { recursive: true, force: true });
});

test("authored SQL example and shared labs run from portable hosted assets", async ({
  page,
}) => {
  await page.goto(`${origin}/index.html#basics/sql-example`);
  await expect(
    page.getByRole("heading", { name: "Hosted modules" }),
  ).toBeVisible();
  const example = page.locator("#sql-example");
  await expect(example.getByRole("textbox")).toContainText(
    "SELECT * FROM users WHERE id = 7",
  );
  await expect(example.getByRole("button", { name: /Run/ })).toBeVisible();
  await expect(example.getByRole("button", { name: /Check/ })).toHaveCount(0);
  await example.getByRole("button", { name: /Run/ }).click();
  await expect(
    example.getByLabel("Pagecraft result sql-example"),
  ).toContainText("Ada");

  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#practice\/lab-one$/);
  const first = page.locator("#lab-one");
  const second = page.locator("#lab-two");
  await first.getByRole("textbox").fill("INSERT INTO users VALUES (8, 'Lin')");
  await first.getByRole("button", { name: /Run/ }).click();
  await second.getByRole("textbox").fill("SELECT * FROM users WHERE id = 8");
  await second.getByRole("button", { name: /Run/ }).click();
  await expect(second.getByLabel("Pagecraft result lab-two")).toContainText(
    "Lin",
  );

  await clickChapter(page, "Basics");
  await clickChapter(page, "Practice");
  await second.getByRole("button", { name: /Run/ }).click();
  await expect(second.getByLabel("Pagecraft result lab-two")).toContainText(
    "Lin",
  );

  await page.reload();
  await expect(first.getByRole("textbox")).toContainText(
    "INSERT INTO users VALUES (8, 'Lin')",
  );
  await expect(second.getByRole("textbox")).toContainText(
    "SELECT * FROM users WHERE id = 8",
  );
  await expect(page.locator("main")).toContainText(/temporary|reset.*reload/i);
  await second.getByRole("button", { name: /Run/ }).click();
  await expect(second.getByLabel("Pagecraft result lab-two")).not.toContainText(
    "Lin",
  );
});

test("persisted page transition keeps the reader, draft store and SQL session usable", async ({
  page,
}) => {
  await page.goto(`${origin}/index.html#practice/lab-one`);
  const first = page.locator("#lab-one");
  const second = page.locator("#lab-two");
  await first.getByRole("textbox").fill("INSERT INTO users VALUES (8, 'Lin')");
  await first.getByRole("button", { name: /Run/ }).click();
  await second.getByRole("textbox").fill("SELECT * FROM users WHERE id = 8");
  await second.getByRole("button", { name: /Run/ }).click();
  await expect(second.getByLabel("Pagecraft result lab-two")).toContainText(
    "Lin",
  );

  await page.evaluate(() => {
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: true }),
    );
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
  });
  await expect(second.getByRole("button", { name: /Run/ })).toBeVisible({
    timeout: 1000,
  });
  await second.getByRole("button", { name: /Run/ }).click();
  await expect(second.getByLabel("Pagecraft result lab-two")).toContainText(
    "Lin",
  );

  const revisedSource = "SELECT * FROM users WHERE id = 7 -- after restore";
  await first.getByRole("textbox").fill(revisedSource);
  await clickChapter(page, "Basics");
  await expect(page).toHaveURL(/#basics\/intro$/);
  await clickChapter(page, "Practice");
  await expect(first.getByRole("textbox")).toContainText(revisedSource);

  await page.evaluate(() => {
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: false }),
    );
  });
  await expect(first.getByRole("textbox")).toHaveCount(0);
  await expect(second.getByRole("textbox")).toHaveCount(0);
});

test("raw source markup is shown as editable text without executing", async ({
  page,
}) => {
  const course = JSON.parse(
    await readFile(join(outputDirectory, "course.json"), "utf8"),
  );
  const source = "<script>window.readerUnsafeMarkup = true</script>";
  course.chapters[0].blocks[1].source = source;
  await page.route("**/course.json", (route) =>
    route.fulfill({ json: course }),
  );

  await page.goto(`${origin}/index.html#basics/sql-example`);
  await expect(page.locator("#sql-example").getByRole("textbox")).toContainText(
    source,
  );
  expect(await page.evaluate(() => window.readerUnsafeMarkup)).toBeUndefined();
});

test("a built Check request cannot silently mount a Run-only module", async ({
  page,
}) => {
  const course = JSON.parse(
    await readFile(join(outputDirectory, "course.json"), "utf8"),
  );
  course.chapters[0].blocks[1].checkRevision = 1;
  await page.route("**/course.json", (route) =>
    route.fulfill({ json: course }),
  );

  await page.goto(`${origin}/index.html#basics/sql-example`);
  const example = page.locator("#sql-example");
  await expect(example).toContainText(/Check/i);
  await expect(example.getByRole("textbox")).toHaveCount(0);
});

test("module block titles render as text", async ({ page }) => {
  const course = JSON.parse(
    await readFile(join(outputDirectory, "course.json"), "utf8"),
  );
  course.chapters[0].blocks[1].title = "Select <strong>one</strong> row";
  await page.route("**/course.json", (route) =>
    route.fulfill({ json: course }),
  );

  await page.goto(`${origin}/index.html#basics/sql-example`);
  const heading = page.locator("#sql-example").getByRole("heading");
  await expect(heading).toHaveText("Select <strong>one</strong> row");
  await expect(heading.locator("strong")).toHaveCount(0);
});

test("an unfragmented lesson keeps its route through history and blocked hash navigation", async ({
  page,
}) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.goto(`${origin}/index.html`);
  await expect(page).toHaveURL(`${origin}/index.html`);
  await expect(
    page.getByRole("heading", { name: "Hosted modules" }),
  ).toBeInViewport({ ratio: 1 });

  const example = page.locator("#sql-example");
  const editor = example.getByRole("textbox");
  let source = "SELECT * FROM users WHERE id = 8";
  await editor.fill(source);
  await expect(example.getByLabel("Save status sql-example")).toContainText(
    "Saved in this browser",
  );
  const incoming = await downloadCourseBackup(page);
  source = "SELECT * FROM users WHERE id = 9";
  incoming.drafts.find((draft) => draft.blockId === "sql-example").source =
    source;
  await page.locator('input[type="file"]').setInputFiles({
    name: "reader-import.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(incoming)),
  });
  await expect(page.getByRole("button", { name: "Apply backup" })).toBeVisible();
  await page.getByRole("button", { name: "Apply backup" }).click();
  await expect(editor).toContainText(source);
  await expect(page).toHaveURL(`${origin}/index.html`);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeLessThan(8);

  await example
    .getByRole("link", { name: "Link to Select a row" })
    .click();
  await expect(page).toHaveURL(/#basics\/sql-example$/);
  await page.goBack();
  await expect(page).toHaveURL(`${origin}/index.html`);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeLessThan(8);
  await expect(
    page.getByRole("heading", { name: "Hosted modules" }),
  ).toBeInViewport({ ratio: 1 });
  await page.goForward();
  await expect(page).toHaveURL(/#basics\/sql-example$/);
  await expect(example).toBeInViewport();
  await expect(editor).toContainText(source);

  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#practice\/lab-one$/);
  await page.goBack();
  await expect(page).toHaveURL(/#basics\/sql-example$/);
  await expect(editor).toContainText(source);
  await page.goBack();
  await expect(page).toHaveURL(`${origin}/index.html`);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeLessThan(8);
  await expect(
    page.getByRole("heading", { name: "Hosted modules" }),
  ).toBeInViewport({ ratio: 1 });
  await expect(editor).toContainText(source);
  await page.goForward();
  await expect(page).toHaveURL(/#basics\/sql-example$/);
  await page.goForward();
  await expect(page).toHaveURL(/#practice\/lab-one$/);

  const blockedPage = await page.context().newPage();
  try {
    await blockedPage.addInitScript(() => {
      Object.defineProperty(window, "indexedDB", {
        configurable: true,
        value: {
          open() {
            throw new DOMException("Synthetic storage denial", "SecurityError");
          },
        },
      });
    });
    await blockedPage.goto(`${origin}/index.html`);
    const blockedExample = blockedPage.locator("#sql-example");
    await blockedExample
      .getByRole("textbox")
      .fill("SELECT * FROM users WHERE id = 8");
    await blockedPage.evaluate(() => {
      location.hash = "#practice/lab-one";
    });
    await expect(
      blockedPage.getByRole("button", { name: "Leave without saving" }),
    ).toBeVisible();
    await expect(blockedPage).toHaveURL(`${origin}/index.html`);
    await expect
      .poll(() => blockedPage.evaluate(() => scrollY))
      .toBeLessThan(8);
    await blockedPage
      .getByRole("button", { name: "Leave without saving" })
      .click();
    await expect(blockedPage).toHaveURL(/#practice\/lab-one$/);
    await expect(
      blockedPage.locator("#lab-one").getByRole("textbox"),
    ).toBeVisible();
  } finally {
    await blockedPage.close();
  }
});

test("failed storage preserves the whole chapter across links and direct history navigation", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", {
      configurable: true,
      value: {
        open() {
          throw new DOMException("Synthetic storage denial", "SecurityError");
        },
      },
    });
  });
  await page.goto(`${origin}/index.html#practice/lab-one`);
  const first = page.locator("#lab-one");
  const second = page.locator("#lab-two");
  await expect(first.getByRole("textbox")).toBeVisible();
  await expect(second.getByRole("textbox")).toBeVisible();
  await first.getByRole("textbox").fill("INSERT INTO users VALUES (8, 'Lin')");
  await second.getByRole("textbox").fill("SELECT * FROM users WHERE id = 8");

  await clickChapter(page, "Basics");
  await expect(page).toHaveURL(/#practice\/lab-one$/);
  await expect(first.getByRole("textbox")).toContainText("INSERT INTO users");
  await expect(second.getByRole("textbox")).toContainText(
    "SELECT * FROM users",
  );
  await expect(
    page.getByRole("button", { name: "Leave without saving" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Keep editing" }).click();
  await second.getByRole("textbox").fill("SELECT * FROM users WHERE id = 7");

  await page.evaluate(() => {
    location.hash = "#basics/intro";
  });
  await expect(page).toHaveURL(/#practice\/lab-one$/);
  await expect(first.getByRole("textbox")).toBeVisible();
  await expect(second.getByRole("textbox")).toContainText("id = 7");

  await downloadCourseBackup(page);
  await page.getByRole("button", { name: "Leave without saving" }).click();
  await expect(page).toHaveURL(/#basics\/intro$/);
  await expect(
    page.getByRole("heading", { name: "A small SQL course" }),
  ).toBeVisible();
});

test("a newer chapter choice supersedes an earlier pending navigation", async ({
  page,
}) => {
  await page.goto(`${origin}/index.html#basics/intro`);
  await expect(page.locator("#sql-example").getByRole("textbox")).toBeVisible();

  await page.evaluate(() => {
    document.querySelector('a.chapter-link[href="#practice/lab-one"]').click();
    document.querySelector('a.chapter-link[href="#basics/intro"]').click();
  });
  await expect(page).toHaveURL(/#basics\/intro$/);
  await expect(page.locator("#sql-example").getByRole("textbox")).toBeVisible();
  await expect(page.locator("#lab-one")).toHaveCount(0);
});

test("reader waits for a held save and preserves a newer edit through A to B to A", async ({
  page,
}) => {
  await holdDraftTransaction(page, {
    operation: "put",
    blockId: "sql-example",
    source: "SELECT * FROM users WHERE id = 7 -- A",
  });

  await page.goto(`${origin}/index.html#basics/sql-example`);
  const example = page.locator("#sql-example");
  const editor = example.getByRole("textbox");
  await expect(editor).toBeVisible();
  await editor.fill("SELECT * FROM users WHERE id = 7 -- A");
  await expect
    .poll(() => page.evaluate(() => window.readerHold.paused))
    .toBe(true);

  await editor.fill("SELECT * FROM users WHERE id = 7 -- B");
  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#basics\/sql-example$/);
  await page.evaluate(() => window.readerHold.release());
  await expect(page).toHaveURL(/#practice\/lab-one$/);
  await clickChapter(page, "Basics");
  await expect(example.getByRole("textbox")).toContainText(
    "SELECT * FROM users WHERE id = 7 -- B",
  );
});

test("a delayed old chapter mount cannot appear after navigation", async ({
  page,
}) => {
  await holdDraftTransaction(page, {
    operation: "get",
    blockId: "sql-example",
  });
  await page.goto(`${origin}/index.html#basics/intro`);
  await expect
    .poll(() => page.evaluate(() => window.readerHold.paused))
    .toBe(true);

  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#basics\/intro$/);
  await page.evaluate(() => window.readerHold.release());
  await expect(page).toHaveURL(/#practice\/lab-one$/);
  await expect(page.locator("#lab-two").getByRole("textbox")).toBeVisible();
  await expect(page.locator("#sql-example")).toHaveCount(0);

  await clickChapter(page, "Basics");
  await expect(page.locator("#sql-example").getByRole("textbox")).toBeVisible();
});
