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
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "playwright/test";
import { clickChapter } from "./reader-test-helpers.mjs";

const fixture = resolve("tests/fixtures/hosted-mixed");
const correctRustSource =
  "pub fn sum_even(limit: u32) -> u32 { (0..=limit).filter(|n| n % 2 == 0).sum() }";

function passingRustReply() {
  const names = ["zero", "one", "six", "seven", "thousand"];
  return {
    success: true,
    exitDetail: "exit code: 0",
    stdout: [
      "running 5 tests",
      ...names.map((name) => `test checks::${name} ... ok`),
      "",
      "test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
      "",
      "running 0 tests",
      "",
      "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
    ].join("\n"),
    stderr: "",
  };
}

async function buildMoved(temporary, courseRoot = fixture) {
  const output = join(temporary, "generated");
  const moved = join(temporary, "moved");
  const build = spawnSync(
    process.execPath,
    [
      "src/authoring/build.mjs",
      courseRoot,
      output,
      join(fixture, "registry.mjs"),
      "--standalone",
    ],
    { encoding: "utf8" },
  );
  expect(build.status, build.stderr || build.stdout).toBe(0);
  const html = await readFile(join(output, "index.html"), "utf8");
  await mkdir(moved);
  await copyFile(join(output, "index.html"), join(moved, "index.html"));
  expect(await readdir(moved)).toEqual(["index.html"]);
  return { html, url: pathToFileURL(join(moved, "index.html")).href };
}

test("the first course links a prediction to an offline query learners can change", async ({
  page,
}) => {
  const temporary = await mkdtemp(join(tmpdir(), "first-course-"));
  try {
    const { url } = await buildMoved(temporary, resolve("examples/first-course"));
    const requests = [];
    await page.route(/^https?:/, (route) => {
      requests.push(route.request().url());
      return route.abort();
    });
    await page.goto(url);
    await page.getByRole("textbox", { name: "Your prediction" }).fill("Harbor");
    const lab = page.locator("#find-name");
    await expect(lab.locator(".prediction-reminder-text")).toHaveText("Harbor");
    const run = lab.getByRole("button", { name: "Run find-name" });
    const result = lab.getByLabel("Pagecraft result find-name");
    await run.click();
    await expect(result).toContainText("Harbor");
    await lab.getByRole("textbox").fill("SELECT * FROM users WHERE id = 3");
    await run.click();
    await expect(result).toContainText("Maple");
    expect(requests).toEqual([]);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("a moved standalone mixed course runs SQL in its Worker and keeps explicit Rust Check", async ({
  page,
}) => {
  const temporary = await mkdtemp(join(tmpdir(), "standalone-reader-"));
  let server;
  try {
    const { html, url } = await buildMoved(temporary);
    expect(html).toContain("Pagecraft contributors");
    expect(html).not.toContain("sourceMappingURL");

    await page.addInitScript(() => {
      const rejectMainThreadWasm = () => {
        throw new Error("SQL engine must run inside a Worker.");
      };
      WebAssembly.compile = rejectMainThreadWasm;
      WebAssembly.instantiate = rejectMainThreadWasm;
    });
    const rustRequests = [];
    await page.route("https://play.rust-lang.org/**", (route) => {
      rustRequests.push(route.request().postDataJSON());
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(passingRustReply()),
      });
    });
    await page.goto(`${url}#basics/lab-one`);
    await expect(page.getByRole("heading", { name: "Basics" })).toBeVisible();
    await expect(
      page.locator("#even-sum").getByRole("button", { name: "Check even-sum" }),
    ).toBeVisible();
    expect(rustRequests).toHaveLength(0);
    const lab = page.locator("#lab-one");
    await lab.getByRole("button", { name: "Run lab-one" }).click();
    await expect(lab.getByLabel("Pagecraft result lab-one")).toContainText(
      "Ada",
    );
    await expect(lab.getByLabel("Pagecraft result lab-one")).toContainText(
      "Heap pages: 1",
    );
    await expect(lab.getByLabel("Pagecraft page inspection")).toHaveClass(
      /module-result-inspection/,
    );
    await expect(lab.getByLabel("Page bytes by offset")).toHaveClass(
      /module-result-byte-grid/,
    );
    expect(page.workers().length).toBeGreaterThan(0);
    const exercise = page.locator("#even-sum");
    await exercise.getByRole("textbox").fill(correctRustSource);
    await exercise.getByRole("button", { name: "Check even-sum" }).click();
    await expect(exercise).toContainText("Current source verified.");
    expect(rustRequests).toHaveLength(1);
    expect(rustRequests[0].tests).toBe(true);
    expect(rustRequests[0].code).toContain(
      "assert_eq!(sum_even(1000), 250500)",
    );

    server = createServer((request, response) => {
      if (request.url?.startsWith("/index.html")) {
        response.writeHead(200, { "content-type": "text/html" }).end(html);
      } else {
        response.writeHead(404).end("no sidecar");
      }
    });
    await new Promise((resolveReady) =>
      server.listen(0, "127.0.0.1", resolveReady),
    );
    await page.goto(
      `http://127.0.0.1:${server.address().port}/index.html#basics/lab-one`,
    );
    const servedLab = page.locator("#lab-one");
    await servedLab.getByRole("button", { name: "Run lab-one" }).click();
    await expect(
      servedLab.getByLabel("Pagecraft result lab-one"),
    ).toContainText("Ada");
  } finally {
    if (server)
      await new Promise((resolveClosed) => server.close(resolveClosed));
    await rm(temporary, { recursive: true, force: true });
  }
});

test("a standalone course keeps its SQL session across chapters and resets it on reload", async ({
  page,
}) => {
  const temporary = await mkdtemp(join(tmpdir(), "standalone-navigation-"));
  try {
    const { url } = await buildMoved(temporary);
    await page.goto(`${url}#basics/lab-one`);
    const first = page.locator("#lab-one");
    await first
      .getByRole("textbox")
      .fill("INSERT INTO users VALUES (8, 'Lin')");
    await first.getByRole("button", { name: "Run lab-one" }).click();
    await expect(first.getByLabel("Pagecraft result lab-one")).toContainText(
      "INSERT 1",
    );
    await expect(first.getByLabel("Save status lab-one")).toContainText(
      /Saved in this browser|Saving unavailable/i,
    );
    const canRestoreDraft = (
      await first.getByLabel("Save status lab-one").textContent()
    ).includes("Saved in this browser");
    await clickChapter(page, "Practice");
    if (!canRestoreDraft) {
      await expect(
        page.getByRole("button", { name: "Leave without saving" }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Leave without saving" }).click();
    }
    await expect(page).toHaveURL(/#practice\/next$/);
    const second = page.locator("#lab-two");
    await second.getByRole("textbox").fill("SELECT * FROM users WHERE id = 8");
    await second.getByRole("button", { name: "Run lab-two" }).click();
    await expect(second.getByLabel("Pagecraft result lab-two")).toContainText(
      "Lin",
    );
    await expect(second.getByLabel("Save status lab-two")).toContainText(
      /Saved in this browser|Saving unavailable/i,
    );
    const secondSaved = (
      await second.getByLabel("Save status lab-two").textContent()
    ).includes("Saved in this browser");
    await page.reload();
    if (secondSaved) {
      await expect(second.getByRole("textbox")).toContainText(
        "SELECT * FROM users WHERE id = 8",
      );
    }
    await second.getByRole("textbox").fill("SELECT * FROM users WHERE id = 8");
    await second.getByRole("button", { name: "Run lab-two" }).click();
    await expect(
      second.getByLabel("Pagecraft result lab-two"),
    ).not.toContainText("Lin");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("storage failure under file delivery keeps editing and exports the latest draft", async ({
  page,
}) => {
  const temporary = await mkdtemp(join(tmpdir(), "standalone-storage-"));
  try {
    const { url } = await buildMoved(temporary);
    await page.addInitScript(() => {
      Object.defineProperty(window, "indexedDB", {
        configurable: true,
        get() {
          throw new Error("storage unavailable in this test");
        },
      });
    });
    await page.goto(`${url}#basics/lab-one`);
    const first = page.locator("#lab-one");
    const source = "SELECT 'latest standalone draft'";
    await first.getByRole("textbox").fill(source);
    await expect(first.getByLabel("Save status lab-one")).toContainText(
      "Saving unavailable",
    );
    await page.getByRole("button", { name: "Course" }).click();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Back up course" }).click(),
    ]);
    const backup = JSON.parse(await readFile(await download.path(), "utf8"));
    expect(backup.drafts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ blockId: "lab-one", source }),
      ]),
    );
    await clickChapter(page, "Practice");
    await expect(
      page.getByRole("button", { name: "Leave without saving" }),
    ).toBeVisible();
    await expect(first.getByRole("textbox")).toContainText(source);
    await page.getByRole("button", { name: "Leave without saving" }).click();
    await expect(page).toHaveURL(/#practice\/next$/);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("moved tablet reader offers one course backup and a dismissible offline license view", async ({
  page,
}) => {
  const temporary = await mkdtemp(join(tmpdir(), "standalone-reader-chrome-"));
  try {
    const { url } = await buildMoved(temporary);
    await page.setViewportSize({ width: 820, height: 1180 });
    await page.goto(`${url}#basics/lab-one`);
    const lab = page.locator("#lab-one");
    const source = "SELECT 'tablet draft'";
    await lab.getByRole("textbox").fill(source);
    const rust = page.locator("#even-sum");
    const rustSource = "pub fn sum_even(_: u32) -> u32 { 42 }";
    await rust.getByRole("textbox").fill(rustSource);

    await page.getByRole("button", { name: "Course" }).click();
    await expect(page.getByRole("button", { name: "Back up course" })).toHaveCount(1);
    await expect(page.getByRole("button", { name: /Export backup for/ })).toHaveCount(0);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Back up course" }).click(),
    ]);
    const backup = JSON.parse(await readFile(await download.path(), "utf8"));
    expect(backup.drafts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ blockId: "lab-one", source }),
        expect.objectContaining({ blockId: "even-sum", source: rustSource }),
      ]),
    );

    const readingPosition = await page.evaluate(() => scrollY);
    if (!(await page.getByRole("button", { name: "Licenses" }).isVisible())) {
      await page.getByRole("button", { name: "Course" }).click();
    }
    await page.getByRole("button", { name: "Licenses" }).click();
    await expect(page.getByRole("link", { name: "Licenses" })).toHaveCount(1);
    await expect(page.getByText("Pagecraft contributors")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByText("Pagecraft contributors")).toBeHidden();
    expect(await page.evaluate(() => scrollY)).toBe(readingPosition);
    await expect(lab.getByRole("textbox")).toContainText(source);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    ).toBe(true);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("authored closing-script text stays inert in standalone title, prose and source", async ({
  page,
}) => {
  const temporary = await mkdtemp(join(tmpdir(), "standalone-content-"));
  try {
    const courseRoot = join(temporary, "course");
    await cp(fixture, courseRoot, { recursive: true });
    const closingScript =
      "</script><script>window.__unsafeStandalone = true</script>";
    const manifestPath = join(courseRoot, "course.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.title = `Safe ${closingScript}`;
    await writeFile(manifestPath, JSON.stringify(manifest));
    await writeFile(
      join(courseRoot, "intro.md"),
      `# Introduction\n\n${closingScript}\n`,
    );
    await writeFile(
      join(courseRoot, "even-sum.rs"),
      `// ${closingScript}\nfn main() {}`,
    );
    const { url } = await buildMoved(temporary, courseRoot);
    await page.goto(`${url}#basics/even-sum`);
    await expect(
      page.getByRole("heading", { name: `Safe ${closingScript}` }),
    ).toBeVisible();
    await expect(page.locator("#intro")).toContainText(closingScript);
    await expect(page.locator("#even-sum").getByRole("textbox")).toContainText(
      closingScript,
    );
    expect(
      await page.evaluate(() => window.__unsafeStandalone),
    ).toBeUndefined();
    expect(await page.locator("script").count()).toBe(2);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
