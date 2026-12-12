import assert from "node:assert/strict";
import { test } from "node:test";
import { GuidanceRevealProgress } from "../src/authoring/guidanceRevealProgress.ts";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createProgress(persist) {
  return new GuidanceRevealProgress({
    blockId: "sum",
    guidanceRevision: 1,
    persist,
    onChange() {},
  });
}

async function flushCompletion() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("a late failed save cannot remove a newer durable reveal", async () => {
  const attempts = [];
  const progress = createProgress((reveal) => {
    const completion = deferred();
    attempts.push({ ...completion, reveal });
    return completion.promise;
  });

  progress.revealHint("identify-input");
  await flushCompletion();
  progress.revealHint("identify-input");
  await flushCompletion();
  assert.equal(attempts.length, 2);

  attempts[1].resolve();
  await flushCompletion();
  assert.equal(progress.status.pendingCount, 0);
  attempts[0].reject(new Error("late failure"));
  await flushCompletion();

  assert.equal(progress.status.pendingCount, 0);
  assert.deepEqual(progress.status.reveal, {
    blockId: "sum",
    guidanceRevision: 1,
    hintIds: ["identify-input"],
    solutionViewed: false,
  });
});

test("a later success keeps an earlier failed hint pending until retry", async () => {
  const attempts = [];
  const progress = createProgress((reveal) => {
    const completion = deferred();
    attempts.push({ ...completion, reveal });
    return completion.promise;
  });

  progress.revealHint("identify-input");
  await flushCompletion();
  attempts[0].reject(new Error("first hint write failed"));
  await flushCompletion();
  assert.equal(progress.status.pendingCount, 1);

  progress.revealSolution();
  await flushCompletion();
  assert.deepEqual(
    attempts.slice(1).map((attempt) => attempt.reveal),
    [{ hintId: "identify-input" }, { solutionViewed: true }],
  );
  attempts[1].reject(new Error("hint retry failed"));
  attempts[2].resolve();
  await flushCompletion();
  assert.equal(progress.status.pendingCount, 1);
  assert.deepEqual(progress.status.reveal, {
    blockId: "sum",
    guidanceRevision: 1,
    hintIds: ["identify-input"],
    solutionViewed: true,
  });

  progress.revealHint("identify-input");
  await flushCompletion();
  assert.deepEqual(attempts[3].reveal, { hintId: "identify-input" });
  attempts[3].resolve();
  await flushCompletion();
  assert.equal(progress.status.pendingCount, 0);
});
