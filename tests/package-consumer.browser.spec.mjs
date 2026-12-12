import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "playwright/test";
import {
  downloadCourseBackup,
  openCourseRestore,
} from "./reader-test-helpers.mjs";

const repository = resolve();
const fixture = resolve("tests/fixtures/hosted-mixed");
const packageVersion = JSON.parse(
  await readFile(join(repository, "package.json"), "utf8"),
).version;
const archiveName = `tutorial-workbench-${packageVersion}.tgz`;
let temporary;
let server;
let origin;
let movedUrl;
let movedGuidanceUrl;
let installedCheckout;
let installedCli;

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result;
}

test.setTimeout(90_000);

test.beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), "tutorial-installed-browser-"));
  const checkout = join(temporary, "course");
  installedCheckout = checkout;
  const vendor = join(checkout, "vendor");
  await mkdir(vendor, { recursive: true });
  await cp(fixture, checkout, { recursive: true });
  const pack = run(
    "npm",
    ["pack", "--json", "--pack-destination", vendor],
    repository,
  );
  assert.equal(JSON.parse(pack.stdout)[0].filename, archiveName);
  await writeFile(
    join(checkout, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { "tutorial-workbench": `file:vendor/${archiveName}` },
    }),
  );
  await writeFile(
    join(checkout, "registry.mjs"),
    [
      'import { rustPlaygroundAuthorModule } from "tutorial-workbench/modules/rust";',
      'import { pagecraftAuthorModule } from "tutorial-workbench/modules/pagecraft";',
      "export default [rustPlaygroundAuthorModule, pagecraftAuthorModule];",
      "",
    ].join("\n"),
  );
  run(
    "npm",
    ["install", "--package-lock-only", "--no-audit", "--no-fund"],
    checkout,
  );
  run("npm", ["ci", "--no-audit", "--no-fund"], checkout);

  const cli = join(checkout, "node_modules/.bin/tutorial");
  installedCli = cli;
  const registry = join(checkout, "registry.mjs");
  const hosted = join(temporary, "hosted");
  const standalone = join(temporary, "standalone");
  run(process.execPath, [cli, "build", checkout, hosted, registry], checkout);
  run(
    process.execPath,
    [cli, "build", checkout, standalone, registry, "--standalone"],
    checkout,
  );
  const moved = join(temporary, "moved");
  await mkdir(moved);
  await copyFile(join(standalone, "index.html"), join(moved, "index.html"));
  movedUrl = pathToFileURL(join(moved, "index.html")).href;

  const guidedCourse = join(temporary, "guided-course");
  const guidedHosted = join(temporary, "guided-hosted");
  const guidedStandalone = join(temporary, "guided-standalone");
  await cp(resolve("tests/fixtures/guidance-course"), guidedCourse, {
    recursive: true,
  });
  run(
    process.execPath,
    [cli, "build", guidedCourse, guidedHosted, registry],
    checkout,
  );
  run(
    process.execPath,
    [cli, "build", guidedCourse, guidedStandalone, registry, "--standalone"],
    checkout,
  );
  const movedGuidance = join(temporary, "moved-guidance");
  await mkdir(movedGuidance);
  await copyFile(
    join(guidedStandalone, "index.html"),
    join(movedGuidance, "index.html"),
  );
  movedGuidanceUrl = pathToFileURL(join(movedGuidance, "index.html")).href;

  server = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const guided = pathname.startsWith("/guidance/");
    const root = guided ? guidedHosted : hosted;
    const relative = guided ? pathname.slice("/guidance".length) : pathname;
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

test("installed init starter reads in hosted and moved standalone output", async ({
  page,
}) => {
  const starter = join(temporary, "starter with spaces");
  const hosted = join(temporary, "starter-hosted");
  const standalone = join(temporary, "starter-standalone");
  const moved = join(temporary, "starter-moved");
  const noRustTools = join(temporary, "starter-no-rust-tools");
  await mkdir(noRustTools);
  for (const arguments_ of [
    [installedCli, "init", starter, "--id", "starter-course"],
    [installedCli, "validate", starter],
    [installedCli, "build", starter, hosted],
    [installedCli, "build", starter, standalone, "--standalone"],
  ]) {
    const result = spawnSync(process.execPath, arguments_, {
      cwd: installedCheckout,
      env: { ...process.env, PATH: noRustTools },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }
  await mkdir(moved);
  await copyFile(join(standalone, "index.html"), join(moved, "index.html"));
  const starterServer = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const filename = resolve(
      hosted,
      `.${pathname === "/" ? "/index.html" : pathname}`,
    );
    if (!filename.startsWith(`${hosted}${sep}`)) {
      response.writeHead(404).end("not found");
      return;
    }
    try {
      const body = await readFile(filename);
      const type =
        { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[
          extname(filename)
        ] ?? "application/octet-stream";
      response.writeHead(200, { "content-type": type }).end(body);
    } catch {
      response.writeHead(404).end("not found");
    }
  });
  try {
    await new Promise((ready) => starterServer.listen(0, "127.0.0.1", ready));
    for (const url of [
      `http://127.0.0.1:${starterServer.address().port}/index.html#getting-started/welcome`,
      `${pathToFileURL(join(moved, "index.html")).href}#getting-started/welcome`,
    ]) {
      await page.goto(url);
      await expect(
        page.getByRole("heading", { name: "Getting started" }),
      ).toBeVisible();
      await expect(page.locator("#welcome")).toContainText(
        "This is your tutorial",
      );
    }
  } finally {
    await new Promise((closed) => starterServer.close(closed));
  }
});

test("installed checkpoint-only course downloads exact bytes from hosted and moved standalone output", async ({
  page,
}) => {
  const checkpointCourse = join(temporary, "checkpoint-course");
  const hosted = join(temporary, "checkpoint-hosted");
  const standalone = join(temporary, "checkpoint-standalone");
  const moved = join(temporary, "checkpoint-moved");
  const noRustTools = join(temporary, "checkpoint-no-rust-tools");
  const payload = Buffer.from([
    0, 255, 60, 104, 49, 62, 33, 60, 47, 104, 49, 62,
  ]);
  await mkdir(checkpointCourse);
  await mkdir(noRustTools);
  await writeFile(
    join(checkpointCourse, "instructions.md"),
    "Save these **exact bytes**.\n",
  );
  await writeFile(join(checkpointCourse, "row-codec.html"), payload);
  await writeFile(
    join(checkpointCourse, "course.json"),
    JSON.stringify({
      formatVersion: 3,
      id: "checkpoint-installed",
      revision: 1,
      title: "Checkpoint installed",
      chapters: [
        {
          id: "basics",
          title: "Basics",
          blocks: [
            {
              id: "row-codec",
              kind: "checkpoint",
              title: "Download <row codec>",
              instructions: "instructions.md",
              file: "row-codec.html",
            },
          ],
        },
      ],
    }),
  );
  for (const arguments_ of [
    [installedCli, "build", checkpointCourse, hosted],
    [installedCli, "build", checkpointCourse, standalone, "--standalone"],
  ]) {
    const built = spawnSync(process.execPath, arguments_, {
      cwd: installedCheckout,
      env: { ...process.env, PATH: noRustTools },
      encoding: "utf8",
    });
    assert.equal(built.status, 0, built.stderr || built.stdout);
  }
  await mkdir(moved);
  await copyFile(join(standalone, "index.html"), join(moved, "index.html"));
  assert.deepEqual(await readdir(moved), ["index.html"]);

  const checkpointServer = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const filename = resolve(
      hosted,
      `.${pathname === "/" ? "/index.html" : pathname}`,
    );
    if (!filename.startsWith(`${hosted}${sep}`)) {
      response.writeHead(404).end("not found");
      return;
    }
    try {
      const body = await readFile(filename);
      const type =
        { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[
          extname(filename)
        ] ?? "application/octet-stream";
      response.writeHead(200, { "content-type": type }).end(body);
    } catch {
      response.writeHead(404).end("not found");
    }
  });
  try {
    await new Promise((ready) =>
      checkpointServer.listen(0, "127.0.0.1", ready),
    );
    await page.setViewportSize({ width: 360, height: 740 });
    for (const url of [
      `http://127.0.0.1:${checkpointServer.address().port}/index.html#basics/row-codec`,
      `${pathToFileURL(join(moved, "index.html")).href}#basics/row-codec`,
    ]) {
      await page.goto(url);
      const block = page.locator("#row-codec");
      await expect(block).toContainText("Download <row codec>");
      await expect(block.locator("strong")).toContainText("exact bytes");
      await expect(block).toContainText("row-codec.html");
      const button = block.getByRole("button", { name: /Download/ });
      await button.focus();
      const downloadEvent = page.waitForEvent("download");
      await page.keyboard.press("Enter");
      const download = await downloadEvent;
      expect(download.suggestedFilename()).toBe("row-codec.html");
      expect(await readFile(await download.path())).toEqual(payload);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
    }
  } finally {
    await new Promise((closed) => checkpointServer.close(closed));
  }
});

test("installed package serves hosted and moved standalone SQL Workers", async ({
  page,
}) => {
  const rustRequests = [];
  await page.route("https://play.rust-lang.org/**", (route) => {
    rustRequests.push(route.request());
    return route.abort();
  });

  for (const url of [
    `${origin}/index.html#basics/lab-one`,
    `${movedUrl}#basics/lab-one`,
  ]) {
    await page.goto(url);
    await expect(page.getByRole("heading", { name: "Basics" })).toBeVisible();
    await expect(
      page.locator("#even-sum").getByRole("button", { name: "Check even-sum" }),
    ).toBeVisible();
    const lab = page.locator("#lab-one");
    await lab.getByRole("button", { name: "Run lab-one" }).click();
    await expect(lab.getByLabel("Pagecraft result lab-one")).toContainText(
      "Ada",
    );
    expect(page.workers().length).toBeGreaterThan(0);
  }
  expect(rustRequests).toHaveLength(0);
});

test("installed Check-only Rust keeps Check without Run in hosted and moved standalone output", async ({ page }) => {
  const courseRoot = join(temporary, "check-only-course");
  const hosted = join(temporary, "check-only-hosted");
  const standalone = join(temporary, "check-only-standalone");
  const moved = join(temporary, "check-only-moved");
  await cp(fixture, courseRoot, { recursive: true });
  const manifestPath = join(courseRoot, "course.json");
  const course = JSON.parse(await readFile(manifestPath, "utf8"));
  course.id = "installed-check-only";
  course.chapters[0].blocks.splice(1, 0,
    {
      id: "greet",
      title: "Write greet",
      kind: "exercise",
      language: "rust",
      runtime: "rust-playground",
      source: "greet.rs",
      exerciseRevision: 1,
      checkRevision: 1,
      runtimeOptions: {
        edition: "2024",
        run: false,
        harnessFile: "greet-tests.rs",
        expectedTests: ["checks::greets"],
      },
    },
    {
      id: "hello-rust",
      title: "Run a Rust example",
      kind: "example",
      language: "rust",
      runtime: "rust-playground",
      source: "hello.rs",
      runtimeOptions: { edition: "2024" },
    },
  );
  await writeFile(manifestPath, JSON.stringify(course));
  await writeFile(join(courseRoot, "greet.rs"), 'pub fn greet() -> &\'static str { "hello" }');
  await writeFile(join(courseRoot, "greet-tests.rs"), "#[cfg(test)] mod checks { use super::greet; #[test] fn greets() { assert_eq!(greet(), \"hello\"); } }");
  await writeFile(join(courseRoot, "hello.rs"), 'fn main() { println!("hello"); }');
  for (const args of [
    [installedCli, "build", courseRoot, hosted, join(installedCheckout, "registry.mjs")],
    [installedCli, "build", courseRoot, standalone, join(installedCheckout, "registry.mjs"), "--standalone"],
  ]) run(process.execPath, args, installedCheckout);
  await mkdir(moved);
  await copyFile(join(standalone, "index.html"), join(moved, "index.html"));
  assert.deepEqual(await readdir(moved), ["index.html"]);

  const checkOnlyServer = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const filename = resolve(hosted, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!filename.startsWith(`${hosted}${sep}`)) {
      response.writeHead(404).end("not found");
      return;
    }
    try {
      const body = await readFile(filename);
      const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[extname(filename)] ?? "application/octet-stream";
      response.writeHead(200, { "content-type": type }).end(body);
    } catch {
      response.writeHead(404).end("not found");
    }
  });
  const requests = [];
  let releaseHeldCheck;
  await page.route("https://play.rust-lang.org/**", async (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    if (body.tests && body.code.includes("// held")) {
      await new Promise((release) => {
        releaseHeldCheck = release;
      });
    }
    const output = body.tests
      ? "running 1 test\ntest checks::greets ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s"
      : "hello\n";
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ success: true, exitDetail: "exit code: 0", stdout: output, stderr: "" }),
    });
  });
  try {
    await new Promise((ready) => checkOnlyServer.listen(0, "127.0.0.1", ready));
    for (const url of [
      `http://127.0.0.1:${checkOnlyServer.address().port}/index.html`,
      pathToFileURL(join(moved, "index.html")).href,
    ]) {
      await page.goto(`${url}#basics/greet`);
      const greet = page.locator("#greet");
      await expect(greet.getByRole("button", { name: "Check greet" })).toBeVisible();
      await expect(greet.getByRole("button", { name: "Run greet" })).toHaveCount(0);
      expect(requests).toHaveLength(0);
      await greet.getByRole("button", { name: "Check greet" }).click();
      await expect(greet).toContainText("Current source verified.");
      expect(requests).toHaveLength(1);
      expect(requests.at(-1).crateType).toBe("lib");
      expect(requests.at(-1).tests).toBe(true);
      expect(requests.at(-1).code).toContain("assert_eq!(greet()");

      const originalSource = 'pub fn greet() -> &\'static str { "hello" }';
      await greet.getByRole("textbox").fill(`${originalSource}\n// held`);
      await greet.getByRole("button", { name: "Check greet" }).click();
      await expect.poll(() => typeof releaseHeldCheck).toBe("function");
      expect(requests).toHaveLength(2);
      await greet.getByRole("textbox").fill(`${originalSource}\n// newer`);
      releaseHeldCheck();
      releaseHeldCheck = undefined;
      await expect(greet).toContainText("test checks::greets ... ok");
      await expect(greet).not.toContainText("Current source verified.");

      await page.goto(`${url}#basics/hello-rust`);
      const hello = page.locator("#hello-rust");
      await expect(hello.getByRole("button", { name: "Run hello-rust" })).toBeVisible();
      await expect(hello.getByRole("button", { name: "Check hello-rust" })).toHaveCount(0);
      await hello.getByRole("button", { name: "Run hello-rust" }).click();
      await expect(hello.getByText("Run succeeded", { exact: true })).toBeVisible();
      await expect(hello).toContainText("hello");
      expect(requests).toHaveLength(3);
      expect(requests.at(-1).crateType).toBe("bin");
      expect(requests.at(-1).tests).toBe(false);

      await page.goto(`${url}#basics/even-sum`);
      const combined = page.locator("#even-sum");
      await expect(combined.getByRole("button", { name: "Run even-sum" })).toBeVisible();
      await expect(combined.getByRole("button", { name: "Check even-sum" })).toBeVisible();
      requests.length = 0;
    }
  } finally {
    releaseHeldCheck?.();
    await new Promise((closed) => checkOnlyServer.close(closed));
  }
});

test("shipped interactive example keeps authored controls and exact checkpoint bytes in hosted and moved output", async ({
  page,
}) => {
  const courseRoot = join(installedCheckout, "interactive-course");
  const installedExample = join(
    installedCheckout,
    "node_modules/tutorial-workbench/examples/interactive-course",
  );
  await cp(installedExample, courseRoot, { recursive: true });
  const authored = JSON.parse(
    await readFile(join(courseRoot, "course.json"), "utf8"),
  );
  const exercise = authored.chapters[0].blocks.find(
    (block) => block.id === "greet",
  );
  const solution = await readFile(
    join(courseRoot, exercise.guidance.solution.source),
    "utf8",
  );
  const checkpoint = authored.chapters[0].blocks.find(
    (block) => block.id === "sample-file",
  );
  const checkpointBytes = await readFile(join(courseRoot, checkpoint.file));
  const registry = join(courseRoot, "registry.mjs");
  const hosted = join(temporary, "interactive-hosted");
  const standalone = join(temporary, "interactive-standalone");
  const moved = join(temporary, "interactive-moved");
  const noRustTools = join(temporary, "interactive-no-rust-tools");
  await mkdir(noRustTools);
  for (const arguments_ of [
    [installedCli, "build", courseRoot, hosted, registry],
    [installedCli, "build", courseRoot, standalone, registry, "--standalone"],
  ]) {
    const built = spawnSync(process.execPath, arguments_, {
      cwd: installedCheckout,
      env: { ...process.env, PATH: noRustTools },
      encoding: "utf8",
    });
    assert.equal(built.status, 0, built.stderr || built.stdout);
  }
  await mkdir(moved);
  await copyFile(join(standalone, "index.html"), join(moved, "index.html"));
  assert.deepEqual(await readdir(moved), ["index.html"]);

  const interactiveServer = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const filename = resolve(
      hosted,
      `.${pathname === "/" ? "/index.html" : pathname}`,
    );
    if (!filename.startsWith(`${hosted}${sep}`)) {
      response.writeHead(404).end("not found");
      return;
    }
    try {
      const body = await readFile(filename);
      const type =
        {
          ".html": "text/html",
          ".js": "text/javascript",
          ".css": "text/css",
          ".wasm": "application/wasm",
        }[extname(filename)] ?? "application/octet-stream";
      response.writeHead(200, { "content-type": type }).end(body);
    } catch {
      response.writeHead(404).end("not found");
    }
  });
  const rustRequests = [];
  await page.route("https://play.rust-lang.org/**", async (route) => {
    const body = route.request().postDataJSON();
    rustRequests.push(body);
    const names = exercise.runtimeOptions.expectedTests;
    const output = body.tests
      ? [
          `running ${names.length} tests`,
          ...names.map((name) => `test ${name} ... ok`),
          `test result: ok. ${names.length} passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s`,
        ].join("\n")
      : "Hello from Rust\n";
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        exitDetail: "exit code: 0",
        stdout: output,
        stderr: "",
      }),
    });
  });
  try {
    await new Promise((ready) =>
      interactiveServer.listen(0, "127.0.0.1", ready),
    );
    for (const url of [
      `http://127.0.0.1:${interactiveServer.address().port}/index.html`,
      pathToFileURL(join(moved, "index.html")).href,
    ]) {
      await page.goto(`${url}#basics/greet`);
      const greet = page.locator("#greet");
      await expect(
        greet.getByRole("button", { name: "Check greet" }),
      ).toBeVisible();
      await expect(
        greet.getByRole("button", { name: "Run greet" }),
      ).toHaveCount(0);
      await expect(
        greet.getByRole("button", { name: "Format greet" }),
      ).toBeVisible();
      await greet.getByRole("button", { name: /Reveal hint/ }).click();
      await expect(greet).toContainText("Return it as a string slice.");
      await greet.getByRole("button", { name: "Reveal solution" }).click();
      expect(await greet.locator(".solution-source").textContent()).toBe(
        solution,
      );
      expect(rustRequests).toHaveLength(0);
      await greet.getByRole("textbox").fill(solution);
      await greet.getByRole("button", { name: "Check greet" }).click();
      await expect(greet).toContainText("Current source verified.");
      expect(rustRequests).toHaveLength(1);
      expect(rustRequests.at(-1).crateType).toBe("lib");
      expect(rustRequests.at(-1).tests).toBe(true);
      expect(rustRequests.at(-1).code).toContain(solution);

      await page.goto(`${url}#basics/hello-rust`);
      const hello = page.locator("#hello-rust");
      await expect(
        hello.getByRole("button", { name: "Run hello-rust" }),
      ).toBeVisible();
      await expect(
        hello.getByRole("button", { name: "Check hello-rust" }),
      ).toHaveCount(0);
      await hello.getByRole("button", { name: "Run hello-rust" }).click();
      await expect(hello.getByText("Hello from Rust", { exact: true })).toBeVisible();
      expect(rustRequests).toHaveLength(2);
      expect(rustRequests.at(-1).crateType).toBe("bin");
      expect(rustRequests.at(-1).tests).toBe(false);

      await page.goto(`${url}#basics/people-sql`);
      const sql = page.locator("#people-sql");
      await sql.getByRole("button", { name: "Run people-sql" }).click();
      await expect(sql.getByLabel("Pagecraft result people-sql")).toContainText(
        "Ada",
      );
      const inspection = sql.getByRole("region", {
        name: "Pagecraft page inspection",
      });
      await expect(inspection).toContainText("Page 1 of 1");
      await expect(inspection).toContainText("Lower: 12");
      await expect(inspection).toContainText("Upper: 247");
      await expect(inspection).toContainText("Slots: 1");
      await expect(inspection).toContainText("0x00F0");
      await expect(inspection).toContainText("01 00 00 00 03 00 41 64 61");
      await page.setViewportSize({ width: 320, height: 700 });
      const bytes = inspection.getByLabel("Page bytes by offset");
      await expect
        .poll(() =>
          bytes.evaluate((element) => getComputedStyle(element).overflowX),
        )
        .toBe("auto");
      await bytes.focus();
      await expect(bytes).toBeFocused();
      await expect(inspection).toContainText(
        "Database pages available to inspect: 1",
      );
      await expect(sql).toContainText("Query work — Heap pages: 1");
      await page.setViewportSize({ width: 1280, height: 720 });

      await page.goto(`${url}#basics/sample-file`);
      const download = page
        .locator("#sample-file")
        .getByRole("button", { name: /Download/ });
      const event = page.waitForEvent("download");
      await download.click();
      const downloaded = await event;
      expect(await readFile(await downloaded.path())).toEqual(checkpointBytes);
      rustRequests.length = 0;
    }
  } finally {
    await new Promise((closed) => interactiveServer.close(closed));
  }
});

test("installed hosted and moved standalone readers restore a course backup", async ({
  page,
}) => {
  const restoredSource = "pub fn sum_even(limit: u32) -> u32 { limit + 12 }";
  const incoming = {
    schemaVersion: 1,
    courseId: "hosted-mixed",
    courseRevision: 1,
    drafts: [
      {
        blockId: "even-sum",
        courseRevision: 1,
        exerciseRevision: 1,
        source: restoredSource,
        revision: 1,
        alternatives: [],
      },
      {
        blockId: "retired-id",
        courseRevision: 1,
        exerciseRevision: 1,
        source: "retained historical draft",
        revision: 1,
        alternatives: [],
      },
    ],
  };

  for (const url of [
    `${origin}/index.html#basics/even-sum`,
    `${movedUrl}#basics/even-sum`,
  ]) {
    await page.goto(url);
    const exercise = page.locator("#even-sum");
    await exercise
      .getByRole("textbox")
      .fill("pub fn sum_even(limit: u32) -> u32 { limit + 7 }");
    await expect(exercise.getByLabel("Save status even-sum")).toContainText(
      "Saved in this browser",
    );
    await openCourseRestore(page);
    await page.locator('input[type="file"]').setInputFiles({
      name: "course-backup.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(incoming)),
    });
    await expect(page.getByText(/retired-id/).first()).toBeVisible();
    await page.getByRole("button", { name: /apply/i }).click();
    await expect(exercise.getByRole("textbox")).toContainText(restoredSource);
    await page.reload();
    await expect(page.locator("#even-sum").getByRole("textbox")).toContainText(
      restoredSource,
    );
    const exported = await downloadCourseBackup(page);
    expect(
      exported.drafts.some((draft) => draft.blockId === "retired-id"),
    ).toBe(true);
  }
});

test("installed hosted and moved standalone guidance reveals persist and restore at narrow width", async ({
  page,
}) => {
  const rustRequests = [];
  await page.route("https://play.rust-lang.org/**", (route) => {
    rustRequests.push(route.request());
    return route.abort();
  });
  await page.setViewportSize({ width: 360, height: 740 });

  for (const url of [
    `${origin}/guidance/index.html#basics/even-sum`,
    `${movedGuidanceUrl}#basics/even-sum`,
  ]) {
    await page.goto(url);
    let exercise = page.locator("#even-sum");
    const hint = exercise.getByRole("button", {
      name: /Reveal hint.*Identify the input/i,
    });
    await hint.focus();
    await page.keyboard.press("Enter");
    await expect(exercise.getByText(/The input is inclusive/)).toBeVisible();
    await expect(exercise.locator(".guidance-status")).toContainText(
      "saved in this browser",
    );
    await page.reload();
    exercise = page.locator("#even-sum");
    await expect(exercise.getByText(/The input is inclusive/)).toBeVisible();

    await openCourseRestore(page);
    await page.getByLabel("Import course backup file").setInputFiles({
      name: "guidance-backup.json",
      mimeType: "application/json",
      buffer: Buffer.from(
        JSON.stringify({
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
          ],
        }),
      ),
    });
    await expect(
      page.getByRole("region", { name: "Backup preview" }),
    ).toContainText(/guidance|reveal/i);
    await page.getByRole("button", { name: "Apply backup" }).click();
    await expect(page.locator(".course-backup-status:not([hidden])")).toContainText(
      /restored/i,
    );
    exercise = page.locator("#even-sum");
    await expect(exercise.getByText(/Try.*limit = 0/)).toBeVisible();
    await expect(exercise.locator(".solution-source")).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);

    const backup = await downloadCourseBackup(page);
    expect(backup.reveals).toEqual([
      {
        blockId: "even-sum",
        guidanceRevision: 1,
        hintIds: ["identify-input", "try-edge"],
        solutionViewed: true,
      },
    ]);
  }
  expect(rustRequests).toHaveLength(0);
});
