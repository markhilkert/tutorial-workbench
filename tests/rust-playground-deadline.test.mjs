import assert from "node:assert/strict";
import { test } from "node:test";
import { createRustPlaygroundRuntime } from "../src/modules/rust/playground.ts";

test("the 30-second deadline covers a stalled body without cancelling independent actions", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signals = [];
  let requestCount = 0;
  const fetchImpl = async (_url, init) => {
    signals.push(init.signal);
    requestCount += 1;
    if (requestCount === 1) {
      return { ok: true, status: 200, json: () => new Promise(() => {}) };
    }
    return new Response(JSON.stringify({
      success: true,
      exitDetail: "exit code: 0",
      stdout: "42\n",
      stderr: "",
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const runtime = createRustPlaygroundRuntime({
    harness: "#[cfg(test)] mod checks { use super::*; #[test] fn answer() { assert_eq!(super::answer(), 42); } }",
    expectedTests: ["checks::answer"],
    fetchImpl,
  });

  const first = runtime.run({ source: "fn main() { println!(\"pending\"); }" });
  await new Promise((resolve) => setImmediate(resolve));
  let firstSettled = false;
  void first.then(() => { firstSettled = true; });

  const independent = await runtime.run({ source: "fn main() { println!(\"42\"); }" });
  assert.equal(independent.kind, "success");
  assert.equal(independent.stdout, "42\n");
  assert.equal(signals[1].aborted, false);

  t.mock.timers.tick(29_999);
  await Promise.resolve();
  assert.equal(firstSettled, false);
  t.mock.timers.tick(1);
  const timedOut = await first;
  assert.equal(timedOut.kind, "timeout");
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);

  const later = await runtime.run({ source: "fn main() { println!(\"42\"); }" });
  assert.equal(later.kind, "success");
  assert.equal(requestCount, 3);
});
