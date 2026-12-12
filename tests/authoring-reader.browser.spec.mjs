import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test } from "playwright/test";

const courseDirectory = resolve("tests/fixtures/hosted-reader");
let outputDirectory;
let server;
let origin;

test.beforeAll(async () => {
  outputDirectory = await mkdtemp(join(tmpdir(), "hosted-reader-route-"));
  const result = spawnSync(
    process.execPath,
    ["src/authoring/build.mjs", courseDirectory, outputDirectory],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);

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
          ".json": "application/json",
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
  if (outputDirectory) {
    await rm(outputDirectory, { recursive: true, force: true });
  }
});

test("an unknown direct link shows not-found instead of another block", async ({
  page,
}) => {
  await page.goto(`${origin}/index.html#missing/block`);
  await expect(
    page.getByRole("heading", { name: "Link not found" }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "First idea" })).toHaveCount(
    0,
  );
});
