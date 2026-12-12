import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { expect, test } from "playwright/test";

const fixture = resolve("tests/fixtures/hosted-mixed");
let temporary;
let server;
let origin;
const requests = [];

test.beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), "lesson-chat-run-snapshot-"));
  const source = join(temporary, "course");
  const output = join(temporary, "output");
  await cp(fixture, source, { recursive: true });
  const manifestPath = join(source, "course.json");
  const course = JSON.parse(await readFile(manifestPath, "utf8"));
  course.formatVersion = 3;
  course.chapters[0].blocks.splice(1, 0, {
    id: "predict-even-sum",
    kind: "prediction",
    title: "Predict the result",
    prompt: "prediction.md",
    activity: "even-sum",
  });
  await writeFile(manifestPath, JSON.stringify(course));
  await writeFile(
    join(source, "prediction.md"),
    "What do you expect this program to print?",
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
      response.end(JSON.stringify({ answer: "Snapshot received." }));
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

test("chat keeps the prediction and source captured when Run started", async ({
  page,
}) => {
  requests.length = 0;
  let releaseRun;
  let markRunStarted;
  const runStarted = new Promise((resolveStarted) => {
    markRunStarted = resolveStarted;
  });
  const heldRun = new Promise((resolveRun) => {
    releaseRun = resolveRun;
  });
  await page.route("https://play.rust-lang.org/**", async (route) => {
    markRunStarted();
    await heldRun;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        exitDetail: "exit code: 0",
        stdout: "RUN_RESULT_MARKER\n",
        stderr: "",
      }),
    });
  });

  await page.goto(`${origin}/index.html#basics/predict-even-sum`);
  const prediction = page
    .locator("#predict-even-sum")
    .getByRole("textbox", { name: "Your prediction" });
  await expect(prediction).toBeEnabled();
  await prediction.fill("PREDICTION_AT_RUN_START");
  await expect(page.locator("#predict-even-sum .prediction-status")).toContainText(
    /saved/i,
  );

  const activity = page.locator("#even-sum");
  const workbench = activity.getByRole("group", {
    name: "even-sum workbench",
  });
  const submittedSource = 'fn main() { println!("SOURCE_AT_RUN_START"); }';
  await workbench.getByRole("textbox").fill(submittedSource);
  await workbench.getByRole("button", { name: "Run even-sum" }).click();
  await runStarted;

  await prediction.fill("PREDICTION_AFTER_RUN_STARTED");
  releaseRun();
  await expect(workbench).toContainText("RUN_RESULT_MARKER");
  await activity.getByRole("button", { name: "Ask about this" }).click();
  await activity
    .getByRole("textbox", { name: "Question for tutor" })
    .fill("What did this run use?");
  await activity.getByRole("button", { name: "Send question" }).click();
  await expect(activity).toContainText("Snapshot received.");

  expect(requests).toHaveLength(1);
  expect(requests[0].context).toContain("PREDICTION_AT_RUN_START");
  expect(requests[0].context).not.toContain("PREDICTION_AFTER_RUN_STARTED");
  expect(requests[0].context).toContain(submittedSource);
  expect(requests[0].context).toContain("RUN_RESULT_MARKER");
});

test("Pagecraft chat describes its learner-visible SQL error", async ({ page }) => {
  requests.length = 0;
  await page.goto(`${origin}/index.html#basics/lab-one`);
  const lab = page.locator("#lab-one");
  const source = "SELECT * FROM secrets";
  await lab.getByRole("textbox").fill(source);
  await lab.getByRole("button", { name: "Run lab-one" }).click();
  const result = lab.getByLabel("Pagecraft result lab-one");
  await expect(result).toContainText(/expected USERS/i);
  const visibleError = await result.evaluate((element) => element.innerText);

  await lab.getByRole("button", { name: "Ask about this" }).click();
  await lab
    .getByRole("textbox", { name: "Question for tutor" })
    .fill("Why did this query fail?");
  await lab.getByRole("button", { name: "Send question" }).click();
  await expect(lab).toContainText("Snapshot received.");

  expect(requests).toHaveLength(1);
  expect(requests[0].context).toContain(source);
  expect(requests[0].context).toContain("expected USERS");
  expect(visibleError).toContain("expected USERS");
});
