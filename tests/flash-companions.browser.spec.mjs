import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "playwright/test";

const path = "/api/srs/tutorial-companions";
const testNames = ["checks::answer_is_expected"];

let outputRoot;
let course;
let tutorialServer;
let companionServer;
let tutorialOrigin;
let companionOrigin;
let realFlashOrigin;
let delivery;
let failures;
let failureStatus;
let configMode;
const notices = (passed) =>
  [
    "running 1 test",
    `test ${testNames[0]} ... ${passed ? "ok" : "FAILED"}`,
    "",
    `test result: ${passed ? "ok. 1 passed; 0 failed" : "FAILED. 0 passed; 1 failed"}; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s`,
  ].join("\n");

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}
async function close(server) {
  if (server?.listening) await new Promise((done) => server.close(done));
}

test.beforeAll(async () => {
  outputRoot = await mkdtemp(join(tmpdir(), "flash-companion-reader-"));
  course = join(outputRoot, "legacy-course-source");
  await mkdir(course);
  await writeFile(
    join(course, "course.json"),
    JSON.stringify({
      formatVersion: 3,
      id: "pagecraft-row-codec",
      revision: 1,
      title: "Synthetic compatibility exercise",
      chapters: [
        {
          id: "row-format",
          title: "Synthetic exercise",
          blocks: [
            {
              id: "codec-exercise",
              kind: "exercise",
              title: "Compatibility exercise",
              language: "rust",
              runtime: "rust-playground",
              source: "codec-starter.rs",
              exerciseRevision: 1,
              checkRevision: 1,
              runtimeOptions: {
                edition: "2024",
                run: false,
                harnessFile: "codec-tests.rs",
                expectedTests: testNames,
              },
            },
          ],
        },
      ],
    }),
  );
  await writeFile(
    join(course, "codec-starter.rs"),
    "pub fn answer() -> u8 { 0 }\n",
  );
  await writeFile(
    join(course, "codec-solution.rs"),
    "pub fn answer() -> u8 { 42 }\n",
  );
  await writeFile(
    join(course, "codec-tests.rs"),
    "#[cfg(test)] mod checks { #[test] fn answer_is_expected() { assert_eq!(super::answer(), 42); } }\n",
  );
  const registry = join(outputRoot, "registry.mjs");
  const authoringUrl = (module) =>
    pathToFileURL(resolve(`src/modules/${module}/authoring.ts`)).href;
  await writeFile(
    registry,
    `
    import { rustPlaygroundAuthorModule } from ${JSON.stringify(authoringUrl("rust"))};
    export default [rustPlaygroundAuthorModule];`,
  );
  const lab = join(outputRoot, "lab-source");
  await mkdir(lab);
  await writeFile(
    join(lab, "course.json"),
    JSON.stringify({
      formatVersion: 3,
      id: "lab-a",
      revision: 1,
      title: "Lab A",
      chapters: [
        {
          id: "intro",
          title: "Introduction",
          blocks: [
            { id: "welcome", kind: "prose", file: "welcome.md" },
            { id: "01-welcome", kind: "prose", file: "welcome.md" },
            {
              id: "build",
              kind: "exercise",
              title: "Build",
              language: "rust",
              runtime: "rust-playground",
              source: "build.rs",
              exerciseRevision: 1,
              checkRevision: 1,
              runtimeOptions: {
                edition: "2024",
                run: false,
                harnessFile: "build-tests.rs",
                expectedTests: ["checks::works"],
              },
            },
            {
              id: "explore",
              kind: "example",
              title: "Explore",
              language: "rust",
              runtime: "rust-playground",
              source: "build.rs",
              runtimeOptions: { edition: "2024" },
            },
          ],
        },
      ],
    }),
  );
  await writeFile(
    join(lab, "welcome.md"),
    "# Welcome\n\nA synthetic introduction.\n",
  );
  await writeFile(join(lab, "build.rs"), "pub fn answer() -> u8 { 0 }\n");
  await writeFile(
    join(lab, "build-tests.rs"),
    "#[cfg(test)] mod checks { #[test] fn works() { assert_eq!(super::answer(), 42); } }\n",
  );
  await writeFile(
    join(lab, "companions.json"),
    JSON.stringify({
      version: 1,
      course_id: "lab-a",
      deck: "Lab A",
      sections: [
        {
          chapter_id: "intro",
          section_id: "welcome",
          trigger: "manual",
          cards: [
            {
              id: "welcome-card",
              front: "What opens the lab?",
              back: "The introduction.",
            },
          ],
        },
        {
          chapter_id: "intro",
          section_id: "01-welcome",
          trigger: "manual",
          cards: [
            {
              id: "digit-card",
              front: "Which ID starts with a digit?",
              back: "01-welcome.",
            },
          ],
        },
        {
          chapter_id: "intro",
          section_id: "build",
          trigger: "check",
          cards: [
            { id: "build-card", front: "What is the answer?", back: "42." },
          ],
        },
      ],
    }),
  );
  for (const [name, flags] of [
    ["pilot", ["--flash-companions"]],
    ["default", []],
    ["lab", ["--flash-companions"]],
    ["lab-default", []],
    ["lab-standalone", ["--standalone"]],
  ]) {
    const built = spawnSync(
      process.execPath,
      [
        "src/authoring/build.mjs",
        name.startsWith("lab") ? lab : course,
        join(outputRoot, name),
        registry,
        ...flags,
      ],
      { encoding: "utf8" },
    );
    assert.equal(built.status, 0, built.stderr || built.stdout);
  }

  companionServer = createServer(async (request, response) => {
    if (request.url !== path) return response.writeHead(404).end();
    response.setHeader("Access-Control-Allow-Origin", tutorialOrigin);
    if (request.method === "OPTIONS") {
      return response
        .writeHead(204, {
          "Access-Control-Allow-Methods": "POST",
          "Access-Control-Allow-Headers": "Content-Type",
        })
        .end();
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    delivery.push(JSON.parse(body));
    if (failures-- > 0) return response.writeHead(failureStatus).end();
    response.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        deck_id: "tutorial-pagecraft-row-codec",
        unlocked: true,
      }),
    );
  });
  companionOrigin = await listen(companionServer);

  tutorialServer = createServer(async (request, response) => {
    const name =
      /^\/(pilot|default|lab-a|lab-default|lab-standalone)\/(?:([a-zA-Z0-9_.-]+))?$/.exec(
        request.url,
      );
    if (!name) return response.writeHead(404).end();
    if (name[2] === "flash-companions.json") {
      if (configMode === "missing") return response.writeHead(404).end();
      if (configMode === "invalid")
        return response
          .writeHead(200, {
            "Content-Type": "application/json",
          })
          .end("not JSON");
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(
          JSON.stringify({ flashMeOrigin: realFlashOrigin ?? companionOrigin }),
        );
      return;
    }
    try {
      const body = await readFile(
        join(
          outputRoot,
          name[1] === "lab-a" ? "lab" : name[1],
          name[2] ?? "index.html",
        ),
      );
      const media = {
        ".html": "text/html",
        ".css": "text/css",
        ".js": "text/javascript",
        ".json": "application/json",
        ".wasm": "application/wasm",
      }[extname(name[2] ?? "index.html")];
      response.writeHead(200, { "Content-Type": media }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  tutorialOrigin = await listen(tutorialServer);
});

test.afterAll(async () => {
  await Promise.all([close(tutorialServer), close(companionServer)]);
  if (outputRoot) await rm(outputRoot, { recursive: true, force: true });
});

async function openCourse(page, { enabled = true } = {}) {
  delivery = [];
  failures = 0;
  failureStatus = 503;
  configMode = "valid";
  const solution = await readFile(join(course, "codec-solution.rs"), "utf8");
  const exercise = page.locator("#codec-exercise");
  let release;
  let intercepted;
  await page.unroute("https://play.rust-lang.org/**");
  await page.route("https://play.rust-lang.org/**", async (route) => {
    const passed = route
      .request()
      .postDataJSON()
      .code.includes(solution.trim());
    intercepted?.();
    if (release)
      await new Promise((done) => {
        release = done;
      });
    await route.fulfill({
      json: {
        success: passed,
        exitDetail: passed ? "exit code: 0" : "exit code: 1",
        stdout: notices(passed),
        stderr: passed ? "" : "test failed",
      },
    });
  });
  await page.goto(
    `${tutorialOrigin}/${enabled ? "pilot" : "default"}/index.html#row-format/codec-exercise`,
  );
  const editor = exercise.getByRole("textbox");
  const check = exercise.getByRole("button", { name: "Check codec-exercise" });
  await expect(check).toBeVisible();
  return {
    solution,
    exercise,
    editor,
    check,
    holdCheck() {
      release = () => {};
      return new Promise((done) => {
        intercepted = done;
      });
    },
    releaseCheck() {
      const done = release;
      release = undefined;
      intercepted = undefined;
      done?.();
    },
  };
}

test("only a verified current draft unlocks MiniFlash companions; a delivery failure can retry without rerunning Check", async ({
  page,
}) => {
  const { solution, exercise, editor, check, holdCheck, releaseCheck } =
    await openCourse(page);
  expect(delivery).toEqual([]);
  await editor.fill("fn incorrect() {}");
  await check.click();
  await expect(
    exercise.getByLabel("Verification codec-exercise"),
  ).toContainText("did not pass");
  expect(delivery).toEqual([]);

  await editor.fill(solution);
  const intercepted = holdCheck();
  await check.click();
  await intercepted;
  await editor.fill(solution + "\n// Changed after submission");
  releaseCheck();
  await expect(
    exercise.getByLabel("Verification codec-exercise"),
  ).not.toContainText("Current source verified.");
  await expect(check).toBeEnabled();
  expect(delivery).toEqual([]);

  failures = 1;
  await check.click();
  await expect(
    exercise.getByLabel("Verification codec-exercise"),
  ).toContainText("Current source verified.");
  const failedDelivery = exercise
    .getByRole("status")
    .filter({ hasText: "Could not unlock" });
  await expect(failedDelivery).toBeVisible();
  await expect(failedDelivery).toContainText("MiniFlash");
  await exercise.getByRole("button", { name: "Retry companion cards" }).click();
  await expect(
    exercise.getByRole("link", { name: "Open Due Today" }),
  ).toHaveAttribute("href", companionOrigin + "/due");
  await expect(
    exercise.getByRole("status").filter({ hasText: "is ready in" }),
  ).toContainText(
    "Pagecraft: row bytes is ready in MiniFlash.",
  );
  expect(delivery).toEqual(
    Array(2).fill({
      course_id: "pagecraft-row-codec",
      section_id: "codec-exercise",
    }),
  );
  await check.click();
  await expect(check).toBeEnabled();
  expect(delivery).toHaveLength(2);
});

test("a reserved deck collision leaves Check verified and does not offer a futile retry", async ({
  page,
}) => {
  const { solution, exercise, editor, check } = await openCourse(page);
  failures = 1;
  failureStatus = 409;
  await editor.fill(solution);
  await check.click();
  await expect(
    exercise.getByLabel("Verification codec-exercise"),
  ).toContainText("Current source verified.");
  const status = exercise
    .getByRole("status")
    .filter({ hasText: "already uses the companion deck ID" });
  await expect(status).toContainText("left unchanged");
  await expect(status).toContainText("Check still passed");
  await expect(
    exercise.getByRole("button", { name: "Retry companion cards" }),
  ).toBeHidden();
  await expect(
    exercise.getByRole("link", { name: "Open Due Today" }),
  ).toHaveCount(0);
  await check.click();
  await expect(check).toBeEnabled();
  expect(delivery).toHaveLength(1);
});

test("definitive Flash rejection keeps the Check pass but points to setup instead of Retry", async ({
  page,
}) => {
  const { solution, exercise, editor, check } = await openCourse(page);
  failures = 1;
  failureStatus = 403;
  await editor.fill(solution);
  await check.click();
  await expect(
    exercise.getByLabel("Verification codec-exercise"),
  ).toContainText("Current source verified.");
  await expect(
    exercise
      .getByRole("status")
      .filter({ hasText: "did not accept companion cards" }),
  ).toContainText("Check still passed");
  await expect(
    exercise.getByRole("button", { name: "Retry companion cards" }),
  ).toBeHidden();
  expect(delivery).toHaveLength(1);
});

for (const mode of ["missing", "invalid"]) {
  test(`definitive ${mode} configuration keeps Check verified without sending or showing Retry`, async ({
    page,
  }) => {
    const { solution, exercise, editor, check } = await openCourse(page);
    configMode = mode;
    await editor.fill(solution);
    await check.click();
    await expect(
      exercise.getByLabel("Verification codec-exercise"),
    ).toContainText("Current source verified.");
    await expect(
      exercise
        .getByRole("status")
        .filter({ hasText: "configuration is missing or invalid" }),
    ).toContainText("Check still passed");
    await expect(
      exercise.getByRole("button", { name: "Retry companion cards" }),
    ).toBeHidden();
    expect(delivery).toEqual([]);
  });
}

test("a throttled delivery may retry while the Check stays verified", async ({
  page,
}) => {
  const { solution, exercise, editor, check } = await openCourse(page);
  failures = 1;
  failureStatus = 429;
  await editor.fill(solution);
  await check.click();
  await expect(
    exercise.getByLabel("Verification codec-exercise"),
  ).toContainText("Current source verified.");
  await exercise.getByRole("button", { name: "Retry companion cards" }).click();
  await expect(
    exercise.getByRole("link", { name: "Open Due Today" }),
  ).toBeVisible();
  expect(delivery).toHaveLength(2);
});

test("default hosted reader does not send companion completions", async ({
  page,
}) => {
  let configRequests = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/flash-companions.json")) configRequests++;
  });
  const { solution, exercise, editor, check } = await openCourse(page, {
    enabled: false,
  });
  await editor.fill(solution);
  await check.click();
  await expect(
    exercise.getByLabel("Verification codec-exercise"),
  ).toContainText("Current source verified.");
  await expect(check).toBeEnabled();
  expect(configRequests).toBe(0);
  expect(delivery).toEqual([]);
});

const flashCheckout = process.env.FLASH_ME_COMPANION_TEST_CHECKOUT;
test("the hosted legacy pilot Check unlocks the real MiniFlash deck and an existing grade survives a replay", async ({
  page,
}) => {
  test.skip(
    !flashCheckout,
    "Set FLASH_ME_COMPANION_TEST_CHECKOUT to an isolated MiniFlash checkout for the two-app test.",
  );
  const data = await mkdtemp(join(tmpdir(), "flash-companion-live-test-"));
  const env = { ...process.env, FLASH_ME_TUTORIAL_ORIGIN: tutorialOrigin };
  delete env.FLASH_ME_TUTORIAL_CATALOG_DIR;
  delete env.FLASH_ME_SERVE_ORIGIN;
  delete env.FLASH_ME_SERVE_LOGIN;
  const flash = spawn(
    process.env.FLASH_ME_COMPANION_TEST_NODE || process.execPath,
    ["server-node/main.ts", "--port", "0", "--study-data-dir", data],
    { cwd: flashCheckout, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const exited = once(flash, "close").catch(() => []);
  try {
    realFlashOrigin = await new Promise((accept, reject) => {
      let output = "";
      let diagnostics = "";
      const timer = setTimeout(
        () => reject(new Error("MiniFlash could not start.")),
        5000,
      );
      flash.stderr.on("data", (chunk) => {
        diagnostics += chunk;
      });
      flash.stdout.on("data", (chunk) => {
        output += chunk;
        const match = /http:\/\/localhost:(\d+)/.exec(output);
        if (match) {
          clearTimeout(timer);
          accept("http://127.0.0.1:" + match[1]);
        }
      });
      flash.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      flash.once("close", () => {
        clearTimeout(timer);
        reject(new Error(diagnostics));
      });
    });
    const due = await page.context().newPage();
    const deckPicker = due.getByLabel("Study deck");
    await due.goto(realFlashOrigin + "/due");
    await expect(deckPicker).toBeEnabled();
    await expect(
      deckPicker.getByRole("option", { name: "Pagecraft: row bytes" }),
    ).toHaveCount(0);

    const { solution, editor, check, exercise } = await openCourse(page);
    await editor.fill(solution);
    await check.click();
    await exercise.getByRole("link", { name: "Open Due Today" }).click();
    await page
      .getByLabel("Study deck")
      .selectOption({ label: "Pagecraft: row bytes" });
    await page.getByRole("button", { name: "Start studying" }).click();
    await expect(page.locator("#due-question")).toContainText("UTF-8");
    await page.getByRole("button", { name: "Show answer" }).click();
    await page.getByRole("button", { name: "Easy", exact: true }).click();
    const api =
      realFlashOrigin +
      "/api/srs/due?source=custom&deck_id=tutorial-pagecraft-row-codec";
    await expect
      .poll(
        async () => (await (await page.request.get(api)).json()).new_remaining,
      )
      .toBe(1);
    const graded = await (await page.request.get(api)).json();
    expect(graded.card.id).toBe("integer-byte-order");

    const replay = await openCourse(page);
    await replay.editor.fill(solution);
    await replay.check.click();
    await expect(
      replay.exercise.getByRole("link", { name: "Open Due Today" }),
    ).toBeVisible();
    expect(await (await page.request.get(api)).json()).toEqual(graded);
    await due.reload();
    await expect(
      deckPicker.getByRole("option", { name: "Pagecraft: row bytes" }),
    ).toHaveCount(1);
  } finally {
    realFlashOrigin = undefined;
    flash.kill();
    await exited;
    await rm(data, { recursive: true, force: true });
  }
});

test("a synthetic course delivers manual and checked groups to the real private server and recovers a lost reply", async ({
  page,
}) => {
  test.setTimeout(60_000);
  test.skip(
    !flashCheckout,
    "Set FLASH_ME_COMPANION_TEST_CHECKOUT to an isolated MiniFlash checkout for the two-app test.",
  );
  const data = await mkdtemp(join(tmpdir(), "flash-companion-lab-live-"));
  const catalogDirectory = await mkdtemp(
    join(tmpdir(), "flash-companion-lab-catalog-"),
  );
  await writeFile(
    join(catalogDirectory, "lab-a.json"),
    await readFile(join(outputRoot, "lab-source", "companions.json")),
  );
  const env = {
    ...process.env,
    FLASH_ME_TUTORIAL_ORIGIN: tutorialOrigin,
    FLASH_ME_TUTORIAL_CATALOG_DIR: catalogDirectory,
  };
  delete env.FLASH_ME_SERVE_ORIGIN;
  delete env.FLASH_ME_SERVE_LOGIN;
  const flash = spawn(
    process.env.FLASH_ME_COMPANION_TEST_NODE || process.execPath,
    ["server-node/main.ts", "--port", "0", "--study-data-dir", data],
    { cwd: flashCheckout, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const exited = once(flash, "close").catch(() => []);
  try {
    realFlashOrigin = await new Promise((accept, reject) => {
      let output = "";
      let diagnostics = "";
      const timer = setTimeout(
        () => reject(new Error("MiniFlash could not start.")),
        5000,
      );
      flash.stderr.on("data", (chunk) => {
        diagnostics += chunk;
      });
      flash.stdout.on("data", (chunk) => {
        output += chunk;
        const match = /http:\/\/localhost:(\d+)/.exec(output);
        if (match) {
          clearTimeout(timer);
          accept("http://127.0.0.1:" + match[1]);
        }
      });
      flash.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      flash.once("close", () => {
        clearTimeout(timer);
        reject(new Error(diagnostics));
      });
    });
    const queue =
      realFlashOrigin + "/api/srs/due?source=custom&deck_id=tutorial-lab-a";
    const completionBodies = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        request.url() === realFlashOrigin + path
      ) {
        completionBodies.push(request.postDataJSON());
      }
    });
    await page.goto(tutorialOrigin + "/lab-a/index.html#intro/welcome");
    expect(
      (
        await (
          await page.request.get(realFlashOrigin + "/api/srs/decks")
        ).json()
      ).decks,
    ).toEqual([]);
    expect(completionBodies).toEqual([]);
    await page
      .locator("#welcome")
      .getByRole("button", { name: "I finished this section" })
      .click();
    const manual = await page
      .locator("#welcome")
      .getByRole("link", { name: "Open Due Today" });
    await expect(manual).toHaveAttribute(
      "href",
      realFlashOrigin + "/due#deck=tutorial-lab-a",
    );
    await expect
      .poll(
        async () =>
          (await (await page.request.get(queue)).json()).new_remaining,
      )
      .toBe(1);
    await manual.click();
    await expect(page).toHaveURL(realFlashOrigin + "/due#deck=tutorial-lab-a");
    await expect(page.getByLabel("Study deck")).toHaveValue("tutorial-lab-a");
    await page.getByRole("button", { name: "Start studying" }).click();
    await expect(page.locator("#due-question")).toContainText("opens the lab");
    const returnToLesson = page.getByRole("link", {
      name: "Return to tutorial: Lab A",
    });
    await expect(returnToLesson).toHaveAttribute(
      "href",
      tutorialOrigin + "/lab-a/#intro/welcome",
    );
    await returnToLesson.click();
    await expect(page).toHaveURL(tutorialOrigin + "/lab-a/#intro/welcome");

    await page.route("https://play.rust-lang.org/**", (route) => {
      const passed = route
        .request()
        .postDataJSON()
        .code.includes("answer() -> u8 { 42 }");
      return route.fulfill({
        json: {
          success: passed,
          exitDetail: passed ? "exit code: 0" : "exit code: 1",
          stdout: `running 1 test\ntest checks::works ... ${passed ? "ok" : "FAILED"}\n\ntest result: ${passed ? "ok. 1 passed; 0 failed" : "FAILED. 0 passed; 1 failed"}; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s`,
          stderr: passed ? "" : "test failed",
        },
      });
    });
    await page.goto(tutorialOrigin + "/lab-a/index.html#intro/build");
    const build = page.locator("#build");
    await build.getByRole("button", { name: "Check build" }).click();
    await expect(build.getByLabel("Verification build")).toContainText(
      "did not pass",
    );
    expect((await (await page.request.get(queue)).json()).new_remaining).toBe(
      0,
    );
    await build.getByRole("textbox").fill("pub fn answer() -> u8 { 42 }\n");
    let lost = true;
    await page.route(realFlashOrigin + path, async (route) => {
      if (!lost) return route.continue();
      lost = false;
      await route.fetch();
      await route.abort("failed");
    });
    await build.getByRole("button", { name: "Check build" }).click();
    await expect(build.getByLabel("Verification build")).toContainText(
      "Current source verified.",
    );
    await expect
      .poll(
        async () =>
          (await (await page.request.get(queue)).json()).new_remaining,
      )
      .toBe(1);
    await page.reload();
    await expect(
      build.getByRole("button", { name: "Retry companion cards" }),
    ).toBeVisible();
    await build.getByRole("button", { name: "Retry companion cards" }).click();
    await expect(
      build.getByRole("link", { name: "Open Due Today" }),
    ).toHaveAttribute("href", realFlashOrigin + "/due#deck=tutorial-lab-a");
    expect((await (await page.request.get(queue)).json()).new_remaining).toBe(
      1,
    );
    expect(completionBodies).toEqual([
      { course_id: "lab-a", section_id: "welcome" },
      { course_id: "lab-a", section_id: "build" },
      { course_id: "lab-a", section_id: "build" },
    ]);
  } finally {
    realFlashOrigin = undefined;
    flash.kill();
    await exited;
    await rm(data, { recursive: true, force: true });
    await rm(catalogDirectory, { recursive: true, force: true });
  }
});

for (const mode of ["lab-default", "lab-standalone"]) {
  test(`${mode} exports only the finished section as native MiniFlash JSON without contacting MiniFlash`, async ({
    page,
  }) => {
    const remoteRequests = [];
    page.on("request", (request) => {
      if (
        request.url().includes("flash-companions.json") ||
        request.url().includes("/api/srs/tutorial-companions")
      ) {
        remoteRequests.push(request.url());
      }
    });
    await page.goto(tutorialOrigin + `/${mode}/index.html#intro/welcome`);
    const downloadPromise = page.waitForEvent("download");
    await page
      .locator("#welcome")
      .getByRole("button", { name: "I finished this section" })
      .click();
    const download = await downloadPromise;
    const exported = JSON.parse(await readFile(await download.path(), "utf8"));
    assert.equal(exported.deck_id, "offline-lab-a");
    assert.equal(exported.cards.length, 1);
    assert.equal(exported.cards[0].id, "welcome-card");
    assert.equal(exported.cards[0].front, "What opens the lab?");
    expect(remoteRequests).toEqual([]);
  });
}

test("offline checked cards follow only the current passing source", async ({ page }) => {
  await page.goto(tutorialOrigin + "/lab-standalone/index.html#intro/build");
  const exercise = page.locator("#build");
  const editor = exercise.getByRole("textbox");
  const check = exercise.getByRole("button", { name: "Check build" });
  const download = exercise.locator(".companion-actions button");
  const verification = exercise.getByLabel("Verification build");
  const externalRequests = [];
  let passed = false;
  let holdResponse = false;
  let notifyRequest;
  let releaseResponse;
  page.on("request", (request) => {
    if (request.url().startsWith("http")) externalRequests.push(request.url());
  });
  await page.route("https://play.rust-lang.org/**", async (route) => {
    if (holdResponse) {
      notifyRequest();
      await new Promise((release) => { releaseResponse = release; });
    }
    return route.fulfill({ json: {
    success: passed,
    exitDetail: passed ? "exit code: 0" : "exit code: 1",
    stdout: [
      "running 1 test",
      `test checks::works ... ${passed ? "ok" : "FAILED"}`,
      "",
      `test result: ${passed ? "ok. 1 passed; 0 failed" : "FAILED. 0 passed; 1 failed"}; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s`,
    ].join("\n"),
    stderr: passed ? "" : "test failed",
    } });
  });

  await expect(editor).toBeVisible();
  await expect(download).toHaveText("Download companion cards");
  await expect(download).toBeHidden();
  await editor.fill("pub fn answer() -> u8 { 0 }\n");
  await check.click();
  await expect(verification).toContainText("Check did not pass.");
  await expect(download).toBeHidden();

  passed = true;
  const passingSource = "pub fn answer() -> u8 { 42 }\n";
  await editor.fill(passingSource);
  await check.click();
  await expect(verification).toContainText("Current source verified.");
  await expect(download).toBeVisible();
  const started = page.waitForEvent("download");
  await download.click();
  const group = JSON.parse(await readFile(await (await started).path(), "utf8"));
  assert.equal(group.deck_id, "offline-lab-a");
  assert.deepEqual(group.cards.map((card) => card.id), ["build-card"]);

  const requestCount = externalRequests.length;
  await editor.fill(passingSource + "// changed after Check");
  await expect(editor).toContainText("changed after Check");
  await expect(download).toBeHidden();
  await expect(verification).not.toContainText("Current source verified.");
  const unexpectedDownload = page.waitForEvent("download", { timeout: 500 }).then(() => true, () => false);
  await download.evaluate((button) => button.click());
  assert.equal(await unexpectedDownload, false, "an invalidated hidden action still exported cards");
  assert.equal(externalRequests.length, requestCount, "editing contacted an external service");
  await editor.fill(passingSource);
  await expect(download).toBeHidden();
  await check.click();
  await expect(download).toBeVisible();

  await page.locator("#explore").getByRole("textbox").fill("pub fn example() {}\n");
  await expect(download).toBeVisible();
  await expect(page.locator("#welcome").getByRole("button", { name: "I finished this section" })).toBeVisible();

  holdResponse = true;
  const requestStarted = new Promise((resolve) => { notifyRequest = resolve; });
  await check.click();
  await requestStarted;
  await editor.fill(passingSource + "// edited during Check");
  await expect(download).toBeHidden();
  const pendingReply = page.waitForResponse("https://play.rust-lang.org/**");
  releaseResponse();
  await pendingReply;
  await expect(verification).not.toContainText("Current source verified.");
  await expect(download).toBeHidden();
  holdResponse = false;

  await editor.fill(passingSource);
  await check.click();
  await expect(download).toBeVisible();
  passed = false;
  await check.click();
  await expect(verification).toContainText("Check did not pass.");
  await expect(download).toBeHidden();
});

test("a valid digit-starting block ID still mounts its manual companion download", async ({
  page,
}) => {
  await page.goto(tutorialOrigin + "/lab-default/index.html#intro/01-welcome");
  const section = page.locator('[id="01-welcome"]');
  await expect(section).toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await section
    .getByRole("button", { name: "I finished this section" })
    .click();
  const download = await downloadPromise;
  const exported = JSON.parse(await readFile(await download.path(), "utf8"));
  assert.equal(exported.deck_id, "offline-lab-a");
  assert.deepEqual(
    exported.cards.map((card) => card.id),
    ["digit-card"],
  );
});
