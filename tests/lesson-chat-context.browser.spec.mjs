import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { expect, test } from "playwright/test";
import { clickChapter } from "./reader-test-helpers.mjs";

const fixture = resolve("tests/fixtures/hosted-mixed");
let temporary;
let server;
let origin;
const requests = [];

test.beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), "lesson-chat-context-"));
  const source = join(temporary, "course");
  const output = join(temporary, "output");
  await cp(fixture, source, { recursive: true });
  const manifestPath = join(source, "course.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.formatVersion = 3;
  manifest.chapters[0].blocks[1].guidance = {
    revision: 1,
    hints: [
      { id: "hidden-hint", title: "A hidden hint", file: "hidden-hint.md" },
    ],
    solution: {
      source: "hidden-solution.rs",
      explanation: "hidden-solution.md",
    },
  };
  manifest.chapters[0].blocks.splice(1, 0, {
    id: "predict-even-sum",
    kind: "prediction",
    title: "Predict the even sum",
    prompt: "prediction.md",
    activity: "even-sum",
  });
  const laterBlocks = manifest.chapters[1].blocks;
  manifest.chapters[0].blocks.push(...laterBlocks);
  manifest.chapters[1].blocks = [
    { id: "fresh-chapter", kind: "prose", file: "fresh.md" },
    {
      ...structuredClone(laterBlocks.at(-1)),
      id: "lab-three",
      title: "A fresh chapter lab",
      runtimeOptions: {
        ...laterBlocks.at(-1).runtimeOptions,
        sessionId: "fresh-chapter-lab",
        lifetime: "block",
      },
    },
  ];
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(
    join(source, "intro.md"),
    "# START_SEGMENT_MARKER\nStart here.",
  );
  await writeFile(
    join(source, "prediction.md"),
    "What result do you expect from this activity?",
  );
  await writeFile(
    join(source, "next.md"),
    "# PRACTICE_PROSE_MARKER\nContinue here.",
  );
  await writeFile(
    join(source, "fresh.md"),
    "# FRESH_CHAPTER_MARKER\nA new lesson starts here.",
  );
  await writeFile(
    join(source, "lab-one.sql"),
    "SELECT 11 AS SKIPPED_BLOCK_MARKER",
  );
  await writeFile(join(source, "hidden-hint.md"), "HIDDEN_HINT_MARKER");
  await writeFile(join(source, "hidden-solution.md"), "HIDDEN_SOLUTION_MARKER");
  await writeFile(
    join(source, "hidden-solution.rs"),
    "fn hidden_solution() {} // HIDDEN_SOURCE_MARKER",
  );
  await writeFile(
    join(source, "even-sum-tests.rs"),
    `${await readFile(join(source, "even-sum-tests.rs"), "utf8")}\n// HIDDEN_HARNESS_MARKER\n`,
  );
  const built = spawnSync(
    process.execPath,
    [
      "src/authoring/build.mjs",
      source,
      output,
      join(fixture, "registry.mjs"),
      "--chat-service",
    ],
    { encoding: "utf8" },
  );
  expect(built.status, built.stderr || built.stdout).toBe(0);

  server = createServer(async (request, response) => {
    if (request.url === "/api/lesson-chat") {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push(JSON.parse(body));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ answer: `Answer ${requests.length}` }));
      return;
    }
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const filename = resolve(
      output,
      `.${pathname === "/" ? "/index.html" : pathname}`,
    );
    if (!filename.startsWith(`${output}${sep}`)) {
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

test.afterAll(async () => {
  if (server) await new Promise((closed) => server.close(closed));
  if (temporary) await rm(temporary, { recursive: true, force: true });
});

test("context follows authored position across skipped chat and an earlier revisit without hidden guidance", async ({
  page,
}) => {
  requests.length = 0;
  await page.route("https://play.rust-lang.org/**", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        success: false,
        exitDetail: "exit code: 1",
        stdout: "",
        stderr: "synthetic compile error",
      }),
    }),
  );
  await page.goto(`${origin}/index.html#basics/even-sum`);
  await page
    .locator("#predict-even-sum")
    .getByRole("textbox", { name: "Your prediction" })
    .fill("PREDICTION_MARKER: I expect six");
  const first = page.locator("#even-sum");
  await first.getByRole("button", { name: "Check even-sum" }).click();
  await first.getByRole("button", { name: "Ask about this" }).click();
  await first
    .getByRole("textbox", { name: "Question for tutor" })
    .fill("Explain this failure");
  await first.getByRole("button", { name: "Send question" }).click();
  await expect(first).toContainText("Answer 1");
  expect(requests[0].context).toContain("START_SEGMENT_MARKER");
  expect(requests[0].context).toContain("PREDICTION_MARKER: I expect six");
  expect(requests[0].context).toContain("synthetic compile error");

  const later = page.locator("#lab-two");
  await later.getByRole("button", { name: "Run lab-two" }).click();
  await expect(later.getByLabel("Pagecraft result lab-two")).toContainText(
    "Ada",
  );
  await later.getByRole("button", { name: "Ask about this" }).click();
  await later
    .getByRole("textbox", { name: "Question for tutor" })
    .fill("How did this row appear?");
  await later.getByRole("button", { name: "Send question" }).click();
  await expect(later).toContainText("Answer 2");
  expect(requests[1].context).toContain("SKIPPED_BLOCK_MARKER");
  expect(requests[1].context).toContain("PRACTICE_PROSE_MARKER");
  expect(requests[1].context).not.toContain("START_SEGMENT_MARKER");

  await clickChapter(page, "Practice");
  await clickChapter(page, "Basics");
  const revisited = page.locator("#even-sum");
  await revisited.getByRole("button", { name: "Check even-sum" }).click();
  await revisited.getByRole("button", { name: "Ask about this" }).click();
  await revisited
    .getByRole("textbox", { name: "Question for tutor" })
    .fill("Review this earlier result");
  await revisited.getByRole("button", { name: "Send question" }).click();
  await expect(revisited).toContainText("Answer 3");
  expect(requests[2].context).toContain("START_SEGMENT_MARKER");
  expect(requests[2].context).toContain("PREDICTION_MARKER: I expect six");
  expect(requests[2].context).not.toContain("PRACTICE_PROSE_MARKER");
  expect(requests[2].context).not.toContain("SKIPPED_BLOCK_MARKER");

  for (const request of requests) {
    expect(request.context).not.toMatch(
      /HIDDEN_(HINT|SOLUTION|SOURCE|HARNESS)_MARKER/,
    );
    expect(request.courseId).toBe("hosted-mixed");
  }
});

test("a first question in another chapter excludes earlier lesson material", async ({
  page,
}) => {
  requests.length = 0;
  await page.goto(`${origin}/index.html#practice/lab-three`);
  const lab = page.locator("#lab-three");
  await lab.getByRole("button", { name: "Run lab-three" }).click();
  await expect(lab.getByLabel("Pagecraft result lab-three")).toContainText(
    "Ada",
  );
  await lab.getByRole("button", { name: "Ask about this" }).click();
  await lab
    .getByRole("textbox", { name: "Question for tutor" })
    .fill("Explain this new lesson");
  await lab.getByRole("button", { name: "Send question" }).click();
  await expect(lab).toContainText("Answer 1");
  expect(requests[0].context).toContain("FRESH_CHAPTER_MARKER");
  expect(requests[0].context).not.toContain("START_SEGMENT_MARKER");
  expect(requests[0].context).not.toContain("SKIPPED_BLOCK_MARKER");
  expect(requests[0].context).not.toContain("PRACTICE_PROSE_MARKER");
});
