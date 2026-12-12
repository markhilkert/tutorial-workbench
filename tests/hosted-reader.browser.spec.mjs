import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test } from "playwright/test";
import { clickChapter } from "./reader-test-helpers.mjs";

const courseDirectory = resolve("tests/fixtures/hosted-reader");
let outputDirectory;
let server;
let origin;

test.beforeAll(async () => {
  outputDirectory = await mkdtemp(join(tmpdir(), "hosted-reader-"));
  const result = spawnSync(
    process.execPath,
    ["src/authoring/build.mjs", courseDirectory, outputDirectory],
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

test("authored prose course builds into a hosted reader with stable links", async ({
  page,
}) => {
  await page.goto(`${origin}/index.html#basics/intro`);
  await expect(
    page.getByRole("heading", { name: "Sample course" }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "First idea" })).toBeVisible();
  await expect(page.locator("main strong")).toHaveText("sample");
  await expect(page.locator("main code")).toHaveText("value");
  expect(await page.evaluate(() => window.readerUnsafeMarkup)).toBeUndefined();

  await clickChapter(page, "Practice");
  await expect(page).toHaveURL(/#practice\/next$/);
  await expect(page.getByRole("heading", { name: "Next idea" })).toBeVisible();

  await page.goto(`${origin}/index.html#basics/intro`);
  await expect(page.getByRole("heading", { name: "First idea" })).toBeVisible();
});

test("tablet reader starts at the lesson heading and reveals dismissible contents", async ({
  page,
}) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.goto(`${origin}/index.html`);
  await expect(page.getByRole("heading", { name: "Sample course" })).toBeInViewport();
  await expect(page.getByRole("heading", { name: "Basics" })).toBeInViewport();
  await page.reload();
  await page.evaluate(
    () =>
      new Promise((resolveFrame) =>
        requestAnimationFrame(() => requestAnimationFrame(resolveFrame)),
      ),
  );
  await expect(page.getByRole("heading", { name: "Sample course" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("heading", { name: "Basics" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("navigation", { name: "Chapters" })).toBeHidden();
  await page.getByRole("button", { name: "Contents" }).click();
  await expect(page.getByRole("navigation", { name: "Chapters" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Basics" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await page.keyboard.press("Escape");
  await expect(page.getByRole("navigation", { name: "Chapters" })).toBeHidden();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  ).toBe(true);

  await page.goto(`${origin}/index.html#practice/next`);
  await expect(page.getByRole("heading", { name: "Next idea" })).toBeInViewport();
});
