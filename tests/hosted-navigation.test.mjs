import assert from "node:assert/strict";
import test from "node:test";
import { departChapter } from "../src/authoring/navigation.ts";

function deferred() {
  let resolve;
  const promise = new Promise((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

test("chapter departure refreshes a stale editor receipt and disposes in the same turn", async () => {
  const firstConfirmation = deferred();
  const secondConfirmation = deferred();
  let firstConfirmations = 0;
  let firstGeneration = 0;
  let finalGeneration;
  const disposed = [];

  const first = {
    async prepareDeparture() {
      firstConfirmations += 1;
      const confirmed = firstGeneration;
      finalGeneration = confirmed;
      firstConfirmation.resolve();
      return {
        status: "saved",
        isCurrent() {
          const current = confirmed === firstGeneration;
          if (current && firstConfirmations > 1) {
            queueMicrotask(() => {
              firstGeneration += 1;
            });
          }
          return current;
        },
      };
    },
    dispose() {
      assert.equal(firstGeneration, finalGeneration);
      disposed.push("first");
    },
  };
  const second = {
    prepareDeparture: () => secondConfirmation.promise,
    dispose() {
      disposed.push("second");
    },
  };

  const leaving = departChapter([first, second]);
  await firstConfirmation.promise;
  assert.equal(firstConfirmations, 1);
  firstGeneration += 1;
  secondConfirmation.resolve({ status: "saved", isCurrent: () => true });
  assert.equal(await leaving, true);
  assert.ok(firstConfirmations >= 2);
  assert.deepEqual(disposed, ["first", "second"]);
});

test("an unavailable editor keeps the whole chapter mounted", async () => {
  const disposed = [];
  const first = {
    prepareDeparture: async () => ({ status: "saved", isCurrent: () => true }),
    dispose: () => disposed.push("first"),
  };
  const second = {
    prepareDeparture: async () => ({
      status: "unavailable",
      isCurrent: () => false,
    }),
    dispose: () => disposed.push("second"),
  };

  assert.equal(await departChapter([first, second]), false);
  assert.deepEqual(disposed, []);
});
