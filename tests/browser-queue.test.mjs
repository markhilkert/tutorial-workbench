import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const wrapper = new URL("../script/browser-test-queue.mjs", import.meta.url).pathname;
const fixtureSource = `
import { appendFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
appendFileSync(process.env.QUEUE_TEST_LOG, "start " + process.env.QUEUE_TEST_LABEL + "\\n");
console.log("RUN " + process.env.QUEUE_TEST_LABEL);
if (process.env.QUEUE_TEST_DESCENDANT) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(process.env.QUEUE_TEST_DESCENDANT, String(child.pid));
  console.log("DESCENDANT READY");
}
setTimeout(() => process.exit(Number(process.env.QUEUE_TEST_EXIT ?? 0)), Number(process.env.QUEUE_TEST_HOLD ?? 0));
`;

function startRun(fixture, directory, label, options = {}) {
  const child = spawn(process.execPath, [wrapper, "--", process.execPath, fixture], {
    env: {
      ...process.env,
      BROWSER_TEST_QUEUE_DIR: join(directory, "queue"),
      BROWSER_TEST_QUEUE_TIMEOUT_MS: String(options.timeout ?? 2000),
      BROWSER_TEST_QUEUE_REPORT_MS: String(options.report ?? 50),
      QUEUE_TEST_LOG: join(directory, "runs.log"),
      QUEUE_TEST_LABEL: label,
      QUEUE_TEST_HOLD: String(options.hold ?? 0),
      QUEUE_TEST_EXIT: String(options.exit ?? 0),
      ...(options.descendant ? { QUEUE_TEST_DESCENDANT: join(directory, "descendant.pid") } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  return {
    child,
    output: () => output,
    done: new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal }))),
  };
}

async function waitFor(run, pattern) {
  const deadline = Date.now() + 3000;
  while (!pattern.test(run.output())) {
    assert.ok(Date.now() < deadline, `Expected ${pattern} in:\n${run.output()}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function withFixture(callback) {
  const directory = await mkdtemp(join(tmpdir(), "browser-queue-"));
  const fixture = join(directory, "fixture.mjs");
  await writeFile(fixture, fixtureSource);
  try {
    await callback(fixture, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("browser queue waits visibly and starts after the active run", async () => {
  await withFixture(async (fixture, directory) => {
    const first = startRun(fixture, directory, "first", { hold: 350 });
    await waitFor(first, /RUN first/);
    const second = startRun(fixture, directory, "second", { report: 50 });
    await waitFor(second, /wait/i);
    assert.equal((await readFile(join(directory, "runs.log"), "utf8")).trim(), "start first");
    assert.deepEqual(await first.done, { code: 0, signal: null });
    assert.deepEqual(await second.done, { code: 0, signal: null });
    assert.match(second.output(), /queue[^\n]*\d+[^\n]*ms/i);
    assert.equal((await readFile(join(directory, "runs.log"), "utf8")).trim(), "start first\nstart second");
  });
});

test("browser queue timeout is a setup failure and never starts tests", async () => {
  await withFixture(async (fixture, directory) => {
    const first = startRun(fixture, directory, "first", { hold: 350 });
    await waitFor(first, /RUN first/);
    const second = startRun(fixture, directory, "second", { timeout: 80, report: 30 });
    const result = await second.done;
    assert.notEqual(result.code, 0);
    assert.match(second.output(), /queue[^\n]*timeout|timeout[^\n]*queue/i);
    assert.doesNotMatch(second.output(), /RUN second/);
    assert.equal((await readFile(join(directory, "runs.log"), "utf8")).trim(), "start first");
    assert.deepEqual(await first.done, { code: 0, signal: null });
  });
});

test("browser queue deadline still prevents launch after a delayed waiter resumes", async () => {
  await withFixture(async (fixture, directory) => {
    const owner = startRun(fixture, directory, "owner", { hold: 350 });
    await waitFor(owner, /RUN owner/);
    const waiter = startRun(fixture, directory, "waiter", { timeout: 150 });
    await waitFor(waiter, /wait/i);
    waiter.child.kill("SIGSTOP");
    try {
      assert.deepEqual(await owner.done, { code: 0, signal: null });
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      waiter.child.kill("SIGCONT");
    }
    assert.notEqual((await waiter.done).code, 0);
    assert.match(waiter.output(), /queue[^\n]*timeout|timeout[^\n]*queue/i);
    assert.doesNotMatch(waiter.output(), /RUN waiter/);
    assert.equal((await readFile(join(directory, "runs.log"), "utf8")).trim(), "start owner");
  });
});

test("cancelling a waiter leaves the active owner's lock intact", async () => {
  await withFixture(async (fixture, directory) => {
    const owner = startRun(fixture, directory, "owner", { hold: 450 });
    await waitFor(owner, /RUN owner/);
    const waiter = startRun(fixture, directory, "waiter");
    await waitFor(waiter, /wait/i);
    waiter.child.kill("SIGTERM");
    await waiter.done;
    const contender = startRun(fixture, directory, "contender", { timeout: 100 });
    assert.notEqual((await contender.done).code, 0);
    assert.doesNotMatch(contender.output(), /RUN contender/);
    assert.deepEqual(await owner.done, { code: 0, signal: null });
    const successor = startRun(fixture, directory, "successor");
    assert.deepEqual(await successor.done, { code: 0, signal: null });
    assert.equal((await readFile(join(directory, "runs.log"), "utf8")).trim(), "start owner\nstart successor");
  });
});

test("browser queue preserves failure and releases after interruption", async () => {
  await withFixture(async (fixture, directory) => {
    const failed = startRun(fixture, directory, "failed", { exit: 7 });
    assert.deepEqual(await failed.done, { code: 7, signal: null });
    const interrupted = startRun(fixture, directory, "interrupted", { hold: 5000, descendant: true });
    await waitFor(interrupted, /DESCENDANT READY/);
    const descendantPid = Number(await readFile(join(directory, "descendant.pid"), "utf8"));
    interrupted.child.kill("SIGTERM");
    await interrupted.done;
    const next = startRun(fixture, directory, "next", { timeout: 1000 });
    assert.deepEqual(await next.done, { code: 0, signal: null });
    assert.match(next.output(), /RUN next/);
    assert.throws(() => process.kill(descendantPid, 0), { code: "ESRCH" });
  });
});
