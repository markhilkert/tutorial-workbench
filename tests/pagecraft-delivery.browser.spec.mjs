import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { expect, test } from "playwright/test";

let outputDirectory;
let server;
let origin;

test.beforeAll(async () => {
  outputDirectory = await mkdtemp(join(tmpdir(), "pagecraft-example-"));
  const rustlessEnvironment = { ...process.env, PATH: "" };
  for (const tool of ["cargo", "rustc"]) {
    const probe = spawnSync(tool, ["--version"], {
      env: rustlessEnvironment,
    });
    expect(probe.error?.code).toBe("ENOENT");
  }
  const build = spawnSync(
    process.execPath,
    ["examples/pagecraft/build.mjs", outputDirectory],
    { encoding: "utf8", env: rustlessEnvironment },
  );
  expect(build.status, build.stderr || build.stdout).toBe(0);
  const notices = await readFile(
    join(outputDirectory, "THIRD-PARTY-NOTICES.txt"),
    "utf8",
  );
  expect(notices).toContain("Pagecraft contributors");
  expect(notices).toContain("@codemirror/view");

  server = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const filename = pathname === "/" ? "index.html" : pathname.slice(1);
    if (!new Set(["index.html", "pagecraft-example.js"]).has(filename)) {
      response.writeHead(404).end("not found");
      return;
    }
    try {
      const body = await readFile(join(outputDirectory, filename));
      const contentType = filename.endsWith(".js")
        ? "text/javascript"
        : "text/html";
      response.writeHead(200, { "content-type": contentType }).end(body);
    } catch {
      response.writeHead(404).end("not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

test.afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (outputDirectory)
    await rm(outputDirectory, { recursive: true, force: true });
});

for (const delivery of ["http", "file"]) {
  test(`portable Pagecraft example executes shared SQL over ${delivery}`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const rejectMainThreadWasm = () => {
        throw new Error("Pagecraft Wasm must execute inside a Worker.");
      };
      WebAssembly.compile = rejectMainThreadWasm;
      WebAssembly.instantiate = rejectMainThreadWasm;
    });
    const requests = [];
    page.on("request", (request) => requests.push(request.url()));
    const url =
      delivery === "http"
        ? `${origin}/index.html`
        : pathToFileURL(join(outputDirectory, "index.html")).href;
    await page.goto(url);

    const first = page.locator("#query-one");
    const second = page.locator("#query-two");
    await first.getByRole("button", { name: "Run query-one" }).click();
    await expect(first.getByLabel("Pagecraft result query-one")).toContainText(
      "Ada",
    );
    await expect(first.getByLabel("Pagecraft result query-one")).toContainText(
      "Heap pages: 1",
    );

    await first
      .getByRole("textbox")
      .fill("INSERT INTO users VALUES (8, 'Lin')");
    await first.getByRole("button", { name: "Run query-one" }).click();
    await second.getByRole("textbox").fill("SELECT * FROM users WHERE id = 8");
    await second.getByRole("button", { name: "Run query-two" }).click();
    await expect(second.getByLabel("Pagecraft result query-two")).toContainText(
      "Lin",
    );
    expect(page.workers().length).toBeGreaterThan(0);
    const artifactFileUrl = pathToFileURL(outputDirectory).href;
    expect(
      requests.every(
        (request) =>
          request.startsWith(origin) ||
          request.startsWith(artifactFileUrl) ||
          request.startsWith("blob:"),
      ),
    ).toBe(true);
    expect(requests.some((request) => request.endsWith("pagecraft.wasm"))).toBe(
      false,
    );
  });

  test(`actual Pagecraft pages remain inspectable with no matching rows over ${delivery}`, async ({
    page,
  }) => {
    const url =
      delivery === "http"
        ? `${origin}/index.html`
        : pathToFileURL(join(outputDirectory, "index.html")).href;
    await page.goto(url);
    const first = page.locator("#query-one");
    const source = first.getByRole("textbox");
    const run = first.getByRole("button", { name: "Run query-one" });
    for (const sql of [
      "INSERT INTO users VALUES (258, 'Zoë')",
      `INSERT INTO users VALUES (8, '${"x".repeat(120)}')`,
      `INSERT INTO users VALUES (9, '${"y".repeat(120)}')`,
    ]) {
      await source.fill(sql);
      await run.click();
      await expect(run).toBeEnabled();
    }
    await source.fill("SELECT * FROM users WHERE id = 999");
    await run.click();
    const result = first.getByLabel("Pagecraft result query-one");
    await expect(result.getByText("SELECT 0", { exact: true })).toBeVisible();
    await expect(result).toContainText("No rows");
    const inspection = result.getByRole("region", {
      name: "Pagecraft page inspection",
    });
    await expect(inspection).toContainText("Page 1 of 2");
    await expect(inspection).toContainText("Lower: 20");
    await expect(inspection).toContainText("Upper: 111");
    await expect(inspection).toContainText("Slots: 3");
    await expect(inspection).toContainText("0x00E0");
    await expect(inspection).toContainText("C3 AB");
    const pages = inspection.getByRole("combobox", { name: "Page" });
    await expect(pages.locator("option")).toHaveCount(2);
    await pages.selectOption({ label: "Page 2" });
    await expect(inspection).toContainText("Page 2 of 2");
    await expect(inspection).toContainText("Lower: 12");
    await expect(inspection).toContainText("Upper: 130");
    await expect(inspection).toContainText("Slots: 1");
    await expect(inspection).toContainText("09 00 00 00 78 00");
    await expect(inspection).not.toContainText("C3 AB");

    await page.setViewportSize({ width: 320, height: 700 });
    const bytes = inspection.getByLabel("Page bytes by offset");
    await expect
      .poll(() =>
        bytes.evaluate((element) => getComputedStyle(element).overflowX),
      )
      .toBe("auto");
    await expect
      .poll(() =>
        bytes.evaluate((element) => element.scrollWidth > element.clientWidth),
      )
      .toBe(true);
    await bytes.focus();
    await expect(bytes).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect
      .poll(() => bytes.evaluate((element) => element.scrollLeft))
      .toBeGreaterThan(0);
    await expect(result).toContainText("Query work — Heap pages: 2");
    await expect(inspection).toContainText(
      "Database pages available to inspect: 2",
    );

    await source.fill("BOGUS");
    await run.click();
    await expect(result).toContainText("unsupported statement: BOGUS");
    await expect(inspection).toContainText("Page 1 of 2");
    await expect(inspection).toContainText("C3 AB");
    await expect(inspection).toContainText(
      "Database pages available to inspect: 2",
    );
    await expect(result).not.toContainText("Query work — Heap pages:");
  });
}
