import assert from "node:assert/strict";
import { test } from "node:test";
import { createRustPlaygroundRuntime } from "../src/modules/rust/playground.ts";

const source = "pub fn sum_even(limit: u32) -> u32 { (0..=limit).filter(|n| n % 2 == 0).sum() }";
const harness = `
#[cfg(test)]
mod checks {
    use super::sum_even;
    #[test] fn zero() { assert_eq!(sum_even(0), 0); }
    #[test] fn one() { assert_eq!(sum_even(1), 0); }
    #[test] fn six() { assert_eq!(sum_even(6), 12); }
    #[test] fn seven() { assert_eq!(sum_even(7), 12); }
    #[test] fn thousand() { assert_eq!(sum_even(1000), 250500); }
}`;
const expectedTests = ["checks::zero", "checks::one", "checks::six", "checks::seven", "checks::thousand"];

function testOutput(failed = []) {
  const lines = expectedTests.map((name) => `test ${name} ... ${failed.includes(name) ? "FAILED" : "ok"}`);
  const count = failed.length;
  return [
    "running 5 tests",
    ...lines,
    "",
    `test result: ${count ? "FAILED" : "ok"}. ${5 - count} passed; ${count} failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s`,
  ].join("\n");
}

function controlledService(reply) {
  const requests = [];
  return {
    requests,
    fetchImpl: async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      return new Response(JSON.stringify(reply), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  };
}

function makeRuntime(reply, options = {}) {
  const service = controlledService(reply);
  const runtime = createRustPlaygroundRuntime({
    edition: "2024",
    harness,
    expectedTests,
    fetchImpl: service.fetchImpl,
    ...options,
  });
  return { runtime, requests: service.requests };
}

function checkRequest() {
  return { source, exerciseRevision: 3, checkRevision: 7 };
}

test("Run sends a standalone Rust program only on action and never verifies it", async () => {
  const { runtime, requests } = makeRuntime({
    success: true,
    exitDetail: "exit code: 0",
    stdout: "42\n",
    stderr: "",
  });
  assert.deepEqual(requests, []);

  const result = await runtime.run({ source: "fn main() { println!(\"42\"); }" });
  assert.equal(result.kind, "success");
  assert.equal(result.stdout, "42\n");
  assert.equal("verification" in result, false);
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0].url).pathname, "/execute");
  assert.equal(requests[0].body.channel, "stable");
  assert.equal(requests[0].body.mode, "debug");
  assert.equal(requests[0].body.edition, "2024");
  assert.equal(requests[0].body.crateType, "bin");
  assert.equal(requests[0].body.tests, false);
  assert.equal(requests[0].body.code, 'fn main() { println!("42"); }');
});

test("Check-only Rust runtime omits Run and keeps library Check requests", async () => {
  const { runtime, requests } = makeRuntime(
    {
      success: true,
      exitDetail: "exit code: 0",
      stdout: testOutput(),
      stderr: "",
    },
    { run: false },
  );
  assert.equal(runtime.run, undefined);
  assert.equal(Object.hasOwn(runtime, "run"), false);
  assert.equal(typeof runtime.format, "function");
  assert.deepEqual(requests, []);
  const result = await runtime.check.execute(checkRequest());
  assert.equal(result.verification.passed, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.crateType, "lib");
  assert.equal(requests[0].body.tests, true);
  assert.ok(requests[0].body.code.includes(harness.trim()));
  const defaultRuntime = makeRuntime({}).runtime;
  assert.equal(runtime.check.executionKey, defaultRuntime.check.executionKey);
});

test("Rust runtime rejects disabling Run without Check", () => {
  assert.throws(
    () => createRustPlaygroundRuntime({ edition: "2024", run: false }),
    /Check/i,
  );
});

test("Check requires all five declared tests and binds pass to learner source and configuration", async () => {
  const { runtime, requests } = makeRuntime({
    success: true,
    exitDetail: "exit code: 0",
    stdout: testOutput(),
    stderr: "",
  });
  const result = await runtime.check.execute(checkRequest());
  assert.equal(result.kind, "success");
  assert.equal(result.verification.passed, true);
  assert.equal(result.verification.source, source);
  assert.equal(result.verification.exerciseRevision, 3);
  assert.equal(result.verification.checkRevision, 7);
  assert.equal(result.verification.executionKey, runtime.check.executionKey);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.crateType, "lib");
  assert.equal(requests[0].body.tests, true);
  assert.ok(requests[0].body.code.includes(source));
  assert.ok(requests[0].body.code.includes(harness.trim()));
  assert.notEqual(result.verification.source, requests[0].body.code);
  for (const name of expectedTests) {
    assert.ok(JSON.stringify(result.verification.evidence).includes(name));
  }

  const changedEdition = makeRuntime({}, { edition: "2021" }).runtime;
  const changedHarness = makeRuntime({}, { harness: `${harness}\n// revision` }).runtime;
  const changedTests = makeRuntime({}, { expectedTests: expectedTests.slice(0, 4) }).runtime;
  assert.notEqual(
    changedEdition.check.executionKey,
    runtime.check.executionKey,
  );
  assert.notEqual(
    changedHarness.check.executionKey,
    runtime.check.executionKey,
  );
  assert.notEqual(
    changedTests.check.executionKey,
    runtime.check.executionKey,
  );
});

test("a complete known test failure is explicit false evidence, not an incomplete report", async () => {
  const { runtime } = makeRuntime({
    success: false,
    exitDetail: "exit code: 101",
    stdout: testOutput(["checks::six"]),
    stderr: "failures: checks::six",
  });
  const result = await runtime.check.execute(checkRequest());
  assert.equal(result.kind, "success");
  assert.equal(result.verification.passed, false);
  assert.equal(result.verification.source, source);
  assert.match(JSON.stringify(result.verification.evidence), /checks::six/);
});
