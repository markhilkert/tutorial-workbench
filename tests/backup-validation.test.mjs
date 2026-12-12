import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBackup, serializeBackup } from "../src/progress/backup.ts";

function makeBackup(evidence) {
  return {
    schemaVersion: 1,
    courseId: "sample",
    courseRevision: 1,
    drafts: [
      {
        blockId: "first",
        courseRevision: 1,
        exerciseRevision: 1,
        source: "typed",
        revision: 1,
        alternatives: [],
        verification: {
          passed: true,
          source: "typed",
          exerciseRevision: 1,
          checkRevision: 1,
          executionKey: "synthetic-v1",
          evidence,
        },
      },
    ],
  };
}

test("verification evidence rejects unsafe or non-JSON object data", () => {
  const circular = {};
  circular.self = circular;
  const accessor = Object.defineProperty({}, "value", {
    enumerable: true,
    get() {
      throw new Error("accessor should not run");
    },
  });
  const unsafeKey = JSON.parse('{"__proto__":{"polluted":true}}');

  for (const evidence of [1n, circular, accessor, unsafeKey]) {
    assert.throws(() => serializeBackup(makeBackup(evidence)), /verification/i);
  }
});

test("parse rejects prototype keys and counts the UTF-8 size before JSON parsing", () => {
  const unsafe = JSON.stringify(makeBackup({ valid: true })).replace(
    '{"valid":true}',
    '{"__proto__":{"polluted":true}}',
  );
  assert.deepEqual(parseBackup(unsafe, "sample", 1), {
    status: "rejected",
    reason: "malformed",
  });

  assert.deepEqual(parseBackup("é".repeat(4 * 1024 * 1024 + 1), "sample", 1), {
    status: "rejected",
    reason: "oversized",
  });
});

test("serialization rejects backups whose bounded fields exceed the raw limit", () => {
  assert.throws(
    () => serializeBackup(makeBackup("x".repeat(8 * 1024 * 1024))),
    /size/i,
  );
});

test("round-trips conflict-only records without inventing an active source", () => {
  const backup = {
    schemaVersion: 1,
    courseId: "sample",
    courseRevision: 1,
    drafts: [
      {
        blockId: "first",
        courseRevision: 1,
        exerciseRevision: 1,
        source: null,
        revision: 0,
        alternatives: [
          {
            source: "recoverable",
            courseRevision: 1,
            exerciseRevision: 1,
            expectedRevision: 1,
          },
        ],
      },
    ],
  };
  const encoded = serializeBackup(backup);

  assert.deepEqual(parseBackup(encoded, "sample", 1), {
    status: "valid",
    backup,
  });
  assert.throws(
    () =>
      serializeBackup({
        ...backup,
        drafts: [{ ...backup.drafts[0], revision: 1 }],
      }),
    /draft revision/i,
  );
  assert.throws(
    () =>
      serializeBackup({
        ...backup,
        drafts: [{ ...backup.drafts[0], alternatives: [] }],
      }),
    /alternative/i,
  );
  assert.throws(
    () =>
      serializeBackup({
        ...backup,
        drafts: [
          {
            ...backup.drafts[0],
            verification: {
              passed: true,
              source: "recoverable",
              exerciseRevision: 1,
              checkRevision: 1,
              executionKey: "synthetic-v1",
              evidence: "synthetic-pass",
            },
          },
        ],
      }),
    /verification/i,
  );
});

test("alternative verification evidence rejects unsafe JSON at the backup boundary", () => {
  const circular = {};
  circular.self = circular;
  const accessor = Object.defineProperty({}, "value", {
    enumerable: true,
    get() {
      throw new Error("accessor should not run");
    },
  });
  const unsafeKey = JSON.parse('{"__proto__":{"polluted":true}}');
  const verification = (evidence) => ({
    passed: true,
    source: "recoverable",
    exerciseRevision: 1,
    checkRevision: 1,
    executionKey: "synthetic-v1",
    evidence,
  });

  for (const evidence of [1n, circular, accessor, unsafeKey]) {
    assert.throws(
      () =>
        serializeBackup({
          schemaVersion: 1,
          courseId: "sample",
          courseRevision: 1,
          drafts: [
            {
              blockId: "first",
              courseRevision: 1,
              exerciseRevision: 1,
              source: "active",
              revision: 1,
              alternatives: [
                {
                  source: "recoverable",
                  courseRevision: 1,
                  exerciseRevision: 1,
                  expectedRevision: 1,
                  verification: verification(evidence),
                },
              ],
            },
          ],
        }),
      /verification/i,
    );
  }
});
