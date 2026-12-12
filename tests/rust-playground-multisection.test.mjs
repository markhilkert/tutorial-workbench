import assert from "node:assert/strict";
import { test } from "node:test";
import { createRustPlaygroundRuntime } from "../src/modules/rust/playground.ts";

const expectedTests = ["checks::zero", "checks::six"];
const source = "pub fn sum_even(limit: u32) -> u32 { (0..=limit).filter(|n| n % 2 == 0).sum() }";
const harness = "#[cfg(test)] mod checks { use super::sum_even; #[test] fn zero() { assert_eq!(sum_even(0), 0); } #[test] fn six() { assert_eq!(sum_even(6), 12); } }";
const unitSection = [
  "running 2 tests",
  "test checks::six ... ok",
  "test checks::zero ... ok",
  "",
  "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
].join("\n");
const emptySection = [
  "running 0 tests",
  "",
  "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
].join("\n");

async function check(stdout, success = true) {
  const runtime = createRustPlaygroundRuntime({
    edition: "2024",
    harness,
    expectedTests,
    fetchImpl: async () => new Response(JSON.stringify({
      success,
      exitDetail: success ? "Exited with status 0" : "Exited with status 101",
      stdout,
      stderr: "Compiling playground\nRunning unittests\nDoc-tests playground",
    }), { status: 200, headers: { "content-type": "application/json" } }),
  });
  return runtime.check.execute({
    source,
    exerciseRevision: 2,
    checkRevision: 3,
  });
}

test("live-shaped unit tests plus a coherent empty doc-test section verify", async () => {
  const result = await check(`\n${unitSection}\n\n\n${emptySection}\n\n`);
  assert.equal(result.kind, "success");
  assert.equal(result.verification.passed, true);
  assert.equal(result.verification.source, source);
  assert.equal(result.verification.exerciseRevision, 2);
  assert.equal(result.verification.checkRevision, 3);
  assert.deepEqual(result.verification.evidence.expectedTests, expectedTests);
});

test("extra nonempty, ignored, duplicate or contradictory sections stay unverified", async (t) => {
  const extra = [
    ["unknown nonempty", "running 1 test\ntest unexpected ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s"],
    ["ignored in extra", "running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s"],
    ["duplicate named section", unitSection],
    ["contradictory empty", "running 0 tests\n\ntest result: FAILED. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s"],
    ["missing extra summary", "running 0 tests"],
  ];
  for (const [name, section] of extra) {
    await t.test(name, async () => {
      const result = await check(`${unitSection}\n\n${section}\n`);
      assert.equal(result.kind, "incomplete");
      assert.notEqual(result.verification?.passed, true);
    });
  }
});
