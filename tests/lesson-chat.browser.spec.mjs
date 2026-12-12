import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "playwright/test";

const fixture = resolve("tests/fixtures/hosted-modules");
let output;
let otherOutput;
let server;
let origin;
let standaloneOutput;
const requests = [];
let failNext = false;

test.beforeAll(async () => {
  output = await mkdtemp(join(tmpdir(), "lesson-chat-browser-"));
  const built = spawnSync(
    process.execPath,
    [
      "src/authoring/build.mjs",
      fixture,
      output,
      join(fixture, "registry.mjs"),
      "--chat-service",
    ],
    { encoding: "utf8" },
  );
  expect(built.status, built.stderr || built.stdout).toBe(0);
  otherOutput = await mkdtemp(join(tmpdir(), "other-lesson-chat-browser-"));
  await cp(output, otherOutput, { recursive: true });
  const otherCourse = JSON.parse(
    await readFile(join(otherOutput, "course.json"), "utf8"),
  );
  otherCourse.id = "other-course";
  otherCourse.title = "Another course";
  await writeFile(
    join(otherOutput, "course.json"),
    JSON.stringify(otherCourse),
  );
  server = createServer(async (request, response) => {
    if (request.url === "/api/lesson-chat") {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push(JSON.parse(body));
      if (failNext) {
        failNext = false;
        response.writeHead(503, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ error: "Tutor temporarily unavailable" }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      const answer =
        requests.at(-1).question === "Show markup"
          ? 'Use `let value = 42;` and show <img src=x onerror="window.chatInjected=true">'
          : `Answer ${requests.length}: ${requests.at(-1).question}`;
      response.end(JSON.stringify({ answer }));
      return;
    }
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    if (pathname === "/standalone.html" && standaloneOutput) {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(await readFile(join(standaloneOutput, "index.html")));
      return;
    }
    const root = pathname.startsWith("/other/") ? otherOutput : output;
    const sitePath =
      root === otherOutput ? pathname.slice("/other".length) : pathname;
    const filename = resolve(
      root,
      `.${sitePath === "/" ? "/index.html" : sitePath}`,
    );
    if (!filename.startsWith(`${root}${sep}`)) {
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
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  origin = `http://127.0.0.1:${server.address().port}`;
});

test("chat-enabled standalone runs on the host and stays offline when moved to a file", async ({
  page,
}) => {
  requests.length = 0;
  standaloneOutput = await mkdtemp(join(tmpdir(), "lesson-chat-standalone-"));
  try {
    const built = spawnSync(
      process.execPath,
      [
        "src/authoring/build.mjs",
        fixture,
        standaloneOutput,
        join(fixture, "registry.mjs"),
        "--standalone",
        "--chat-service",
      ],
      { encoding: "utf8" },
    );
    expect(built.status, built.stderr || built.stdout).toBe(0);
    await page.goto(`${origin}/standalone.html#basics/sql-example`);
    const block = page.locator("#sql-example");
    await block.getByRole("button", { name: "Run sql-example" }).click();
    await expect(
      block.getByLabel("Pagecraft result sql-example"),
    ).toContainText("Ada");
    await block.getByRole("button", { name: "Ask about this" }).click();
    await block
      .getByRole("textbox", { name: "Question for tutor" })
      .fill("Why Ada?");
    await block.getByRole("button", { name: "Send question" }).click();
    await expect(block).toContainText("Answer 1: Why Ada?");
    expect(requests).toHaveLength(1);

    await page.goto(pathToFileURL(join(standaloneOutput, "index.html")).href);
    await expect(
      page.getByRole("heading", { name: "Hosted modules" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Ask about this" }),
    ).toHaveCount(0);
    expect(requests).toHaveLength(1);
  } finally {
    const path = standaloneOutput;
    standaloneOutput = undefined;
    await rm(path, { recursive: true, force: true });
  }
});

test.afterAll(async () => {
  if (server) await new Promise((closed) => server.close(closed));
  if (output) await rm(output, { recursive: true, force: true });
  if (otherOutput) await rm(otherOutput, { recursive: true, force: true });
});

test("chat sends only on explicit request and follows up beside the submitted result", async ({
  page,
}) => {
  requests.length = 0;
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.goto(`${origin}/index.html#basics/sql-example`);
  const block = page.locator("#sql-example");
  await block.getByRole("button", { name: "Run sql-example" }).click();
  await expect(block.getByLabel("Pagecraft result sql-example")).toContainText(
    "Ada",
  );
  expect(requests).toHaveLength(0);

  await block.getByRole("button", { name: "Ask about this" }).click();
  await expect(block).toContainText(/sent to|send to|share with/i);
  const question = block.getByRole("textbox", { name: "Question for tutor" });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await question.fill("Why did Ada appear?");
  expect(requests).toHaveLength(0);
  await block.getByRole("button", { name: "Send question" }).click();
  await expect(block).toContainText("Answer 1: Why did Ada appear?");
  expect(requests).toHaveLength(1);
  expect(requests[0].question).toBe("Why did Ada appear?");
  const firstContext = JSON.stringify(requests[0]);
  expect(firstContext).toContain("Basics");
  expect(firstContext).toContain("SELECT");
  expect(firstContext).toContain("Ada");

  await question.fill("What if the id were 8?");
  await block.getByRole("button", { name: "Send question" }).click();
  await expect(block).toContainText("Answer 2: What if the id were 8?");
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[1])).toContain("Why did Ada appear?");
  expect(JSON.stringify(requests[1])).toContain(
    "Answer 1: Why did Ada appear?",
  );
  expect(requests[1].courseId).toBe("hosted-modules");
  expect(requests[1].blockId).toBe("sql-example");
});

test("chat describes the page selected after the submitted SQL result", async ({
  page,
}) => {
  requests.length = 0;
  await page.goto(`${origin}/index.html#basics/sql-example`);
  const block = page.locator("#sql-example");
  const source = block.getByRole("textbox");
  const run = block.getByRole("button", { name: "Run sql-example" });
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
  const result = block.getByLabel("Pagecraft result sql-example");
  await expect(result.getByText("SELECT 0", { exact: true })).toBeVisible();
  const inspection = block.getByRole("region", {
    name: "Pagecraft page inspection",
  });
  await expect(inspection).toContainText("Page 1 of 2");
  const pages = inspection.getByRole("combobox", { name: "Page" });
  await pages.selectOption({ label: "Page 2" });
  await expect(inspection).toContainText("Page 2 of 2");
  const selectedBytes = await inspection
    .getByLabel("Page bytes by offset")
    .textContent();

  await block.getByRole("button", { name: "Ask about this" }).click();
  await block
    .getByRole("textbox", { name: "Question for tutor" })
    .fill("Explain the page I selected");
  await block.getByRole("button", { name: "Send question" }).click();
  await expect(block).toContainText("Answer 1: Explain the page I selected");
  expect(requests[0].context).toContain("Page 2 of 2");
  expect(requests[0].context).toContain(selectedBytes?.trim());
  expect(requests[0].context).not.toContain("Page 1 of 2");
  expect(requests[0].context).toContain("SELECT * FROM users WHERE id = 999");

  await pages.selectOption({ label: "Page 1" });
  await expect(inspection).toContainText("Page 1 of 2");
  const firstPageBytes = await inspection
    .getByLabel("Page bytes by offset")
    .textContent();
  await block
    .getByRole("textbox", { name: "Question for tutor" })
    .fill("What about the first page?");
  await block.getByRole("button", { name: "Send question" }).click();
  await expect(block).toContainText("Answer 2: What about the first page?");
  expect(requests[1].context).toContain("Page 1 of 2");
  expect(requests[1].context).toContain(firstPageBytes?.trim());
  expect(requests[1].context).not.toContain("Page 2 of 2");
  expect(requests[1].turns).toEqual([
    { role: "user", content: "Explain the page I selected" },
    { role: "assistant", content: "Answer 1: Explain the page I selected" },
  ]);
});

test("global chat setting stays off across reload and failed sends keep the draft", async ({
  page,
}) => {
  requests.length = 0;
  await page.goto(`${origin}/index.html#basics/sql-example`);
  const block = page.locator("#sql-example");
  await block.getByRole("button", { name: "Run sql-example" }).click();
  await expect(block.getByLabel("Pagecraft result sql-example")).toContainText(
    "Ada",
  );
  await page.getByRole("button", { name: "Course", exact: true }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("checkbox", { name: "Enable lesson chat" }).uncheck();
  expect(requests).toHaveLength(0);
  await page.reload();
  await page.getByRole("button", { name: "Course", exact: true }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(
    page.getByRole("checkbox", { name: "Enable lesson chat" }),
  ).not.toBeChecked();
  await expect(
    block.getByRole("button", { name: "Ask about this" }),
  ).toHaveCount(0);
  await page.goto(`${origin}/other/index.html#basics/sql-example`);
  await page.getByRole("button", { name: "Course", exact: true }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(
    page.getByRole("checkbox", { name: "Enable lesson chat" }),
  ).not.toBeChecked();
  await expect(
    block.getByRole("button", { name: "Ask about this" }),
  ).toHaveCount(0);
  await page.getByRole("checkbox", { name: "Enable lesson chat" }).check();
  await page.getByRole("button", { name: "Close settings" }).click();
  await block.getByRole("button", { name: "Run sql-example" }).click();
  await block.getByRole("button", { name: "Ask about this" }).click();
  const question = block.getByRole("textbox", { name: "Question for tutor" });
  await question.fill("Explain this result");
  failNext = true;
  await block.getByRole("button", { name: "Send question" }).click();
  await expect(block).toContainText("Tutor temporarily unavailable");
  await expect(question).toHaveValue("Explain this result");
  await block.getByRole("button", { name: "Send question" }).click();
  await expect(block).toContainText("Answer 2: Explain this result");
  expect(requests).toHaveLength(2);
});

test("model answer markup remains text beside the result", async ({ page }) => {
  requests.length = 0;
  await page.goto(`${origin}/index.html#basics/sql-example`);
  const block = page.locator("#sql-example");
  await block.getByRole("button", { name: "Run sql-example" }).click();
  await expect(block.getByLabel("Pagecraft result sql-example")).toContainText(
    "Ada",
  );
  await expect(
    block.getByRole("button", { name: "Ask about this" }),
  ).toBeVisible();
  await block.getByRole("button", { name: "Ask about this" }).click();
  await block
    .getByRole("textbox", { name: "Question for tutor" })
    .fill("Show markup");
  await block.getByRole("button", { name: "Send question" }).click();
  await expect(block).toContainText(
    '<img src=x onerror="window.chatInjected=true">',
  );
  await expect(block.locator(".lesson-chat-answer code")).toHaveText(
    "let value = 42;",
  );
  expect(await page.evaluate(() => window.chatInjected)).toBeUndefined();
  expect(await block.locator("img").count()).toBe(0);
});
