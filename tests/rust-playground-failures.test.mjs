import assert from "node:assert/strict";
import { test } from "node:test";
import { createRustPlaygroundRuntime } from "../src/modules/rust/playground.ts";

const learnerSource = "pub fn answer() -> u32 { 42 }";
const harness = "#[cfg(test)] mod checks { use super::*; #[test] fn expected_answer() { assert_eq!(answer(), 42); } }";
const passingOutput = [
  "running 1 test",
  "test checks::expected_answer ... ok",
  "",
  "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
].join("\n");

function response(body, status = 200) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function adapter(fetchImpl) {
  const runtime = createRustPlaygroundRuntime({
    harness,
    expectedTests: ["checks::expected_answer"],
    fetchImpl,
  });
  return {
    runtime,
    request: {
      source: learnerSource,
      exerciseRevision: 1,
      checkRevision: 2,
    },
  };
}

test("missing, ignored, duplicate and contradictory test proof cannot verify", async (t) => {
  const cases = [
    ["missing named test", "running 1 test\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s"],
    ["ignored named test", passingOutput.replace("... ok", "... ignored").replace("1 passed; 0 failed; 0 ignored", "0 passed; 0 failed; 1 ignored")],
    ["duplicate named test", passingOutput.replace("test checks::expected_answer ... ok", "test checks::expected_answer ... ok\ntest checks::expected_answer ... ok")],
    ["contradictory summary", passingOutput.replace("1 passed; 0 failed", "0 passed; 1 failed")],
    ["truncated summary", passingOutput.replace(/test result:.*$/m, "")],
  ];
  for (const [name, stdout] of cases) {
    await t.test(name, async () => {
      const { runtime, request } = adapter(async () => response({
        success: true,
        exitDetail: "exit code: 0",
        stdout,
        stderr: "",
      }));
      const result = await runtime.check.execute(request);
      assert.equal(result.kind, "incomplete");
      assert.notEqual(result.verification?.passed, true);
    });
  }
});

test("an unclassified Playground failure retains diagnostics without guessing a phase", async () => {
  const { runtime, request } = adapter(async () => response({
    success: false,
    exitDetail: "exit code: 1",
    stdout: "partial program output",
    stderr: "error[E0308]: mismatched types",
  }));
  for (const action of [
    () => runtime.run({ source: "fn main() {}" }),
    () => runtime.check.execute(request),
  ]) {
    const result = await action();
    assert.equal(result.kind, "execution-error");
    assert.match(result.stdout, /partial program output/);
    assert.match(result.details, /E0308/);
  }
});

test("HTTP, JSON, shape and network failures stay service failures", async (t) => {
  const cases = [
    ["HTTP", async () => response({ error: "busy" }, 503)],
    ["JSON", async () => response("{broken")],
    ["shape", async () => response({ success: true, stdout: "42" })],
    ["network", async () => { throw new TypeError("offline"); }],
  ];
  for (const [name, fetchImpl] of cases) {
    await t.test(name, async () => {
      const { runtime } = adapter(fetchImpl);
      const result = await runtime.run({ source: "fn main() {}" });
      assert.equal(result.kind, "service-error");
      assert.equal("verification" in result, false);
    });
  }
});

test("Format sends only editable source and rejects unknown edition before transport", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return response({
      success: true,
      exitDetail: "exit code: 0",
      code: "fn main() {\n    println!(\"42\");\n}\n",
      stdout: "",
      stderr: "",
    });
  };
  const { runtime } = adapter(fetchImpl);
  const result = await runtime.format({ source: 'fn main(){println!("42");}' });
  assert.equal(result.kind, "success");
  assert.match(result.source, /println!/);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, "/format");
  assert.equal(calls[0].body.code, 'fn main(){println!("42");}');
  assert.ok(!calls[0].body.code.includes(harness));
  assert.equal(calls[0].body.edition, "2024");
  assert.throws(() => createRustPlaygroundRuntime({
    edition: "2018",
    harness,
    expectedTests: ["checks::expected_answer"],
    fetchImpl,
  }), /edition/i);
  assert.throws(() => createRustPlaygroundRuntime({
    edition: "2024",
    channel: "nightly",
    harness,
    expectedTests: ["checks::expected_answer"],
    fetchImpl,
  }), /channel|option/i);
  assert.throws(() => createRustPlaygroundRuntime({
    edition: "2024",
    harness,
    expectedTests: [],
    fetchImpl,
  }), /test/i);
  assert.equal(calls.length, 1);
});

test("explicit null Rust edition is rejected before transport", () => {
  let calls = 0;
  assert.throws(() => createRustPlaygroundRuntime({
    edition: null,
    harness,
    expectedTests: ["checks::expected_answer"],
    fetchImpl: async () => { calls += 1; throw new Error("unexpected request"); },
  }), /edition/i);
  assert.equal(calls, 0);
});

test("a root-level Rust test name is valid declared evidence", async () => {
  const runtime = createRustPlaygroundRuntime({
    harness: "#[test] fn expected_answer() { assert_eq!(answer(), 42); }",
    expectedTests: ["expected_answer"],
    fetchImpl: async () => response({
      success: true,
      exitDetail: "exit code: 0",
      stdout: passingOutput.replace("checks::expected_answer", "expected_answer"),
      stderr: "",
    }),
  });
  const result = await runtime.check.execute({
    source: learnerSource,
    exerciseRevision: 1,
    checkRevision: 2,
  });
  assert.equal(result.verification?.passed, true);
});
