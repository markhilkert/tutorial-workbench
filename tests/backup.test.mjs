import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBackup, serializeBackup } from "../src/progress/backup.ts";

const backup = {
  schemaVersion: 1,
  courseId: "sample",
  courseRevision: 1,
  drafts: [
    {
      blockId: "first",
      courseRevision: 1,
      exerciseRevision: 1,
      source: "typed",
      revision: 2,
      alternatives: [
        {
          source: "earlier",
          courseRevision: 1,
          exerciseRevision: 1,
          expectedRevision: 1,
        },
      ],
      verification: {
        passed: true,
        source: "typed",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: { test: "synthetic-pass", count: 1 },
      },
    },
    {
      blockId: "future-block",
      courseRevision: 1,
      exerciseRevision: 1,
      source: "unknown ID stays portable",
      revision: 1,
      alternatives: [],
    },
  ],
};

test("versioned backup round-trips drafts, unknown IDs and JSON verification", () => {
  const encoded = serializeBackup(backup);
  assert.deepEqual(parseBackup(encoded, "sample", 1), {
    status: "valid",
    backup,
  });
});

test("malformed, newer, wrong-course and oversized backups are rejected", () => {
  const encoded = serializeBackup(backup);
  assert.deepEqual(parseBackup("{", "sample", 1), {
    status: "rejected",
    reason: "malformed",
  });
  assert.deepEqual(
    parseBackup(JSON.stringify({ ...backup, schemaVersion: 3 }), "sample", 1),
    { status: "rejected", reason: "newer-schema" },
  );
  assert.deepEqual(parseBackup(encoded, "another-course", 1), {
    status: "rejected",
    reason: "wrong-course",
  });
  assert.deepEqual(parseBackup(encoded, "sample", 2), {
    status: "rejected",
    reason: "wrong-revision",
  });
  assert.deepEqual(parseBackup("x".repeat(8 * 1024 * 1024 + 1), "sample", 1), {
    status: "rejected",
    reason: "oversized",
  });
});

test("version 2 canonicalizes guidance records and retains historical IDs", () => {
  const v2 = {
    schemaVersion: 2,
    courseId: "sample",
    courseRevision: 1,
    drafts: [backup.drafts[1], backup.drafts[0]],
    reveals: [
      {
        blockId: "future-block",
        guidanceRevision: 3,
        hintIds: ["z-hint", "a-hint"],
        solutionViewed: false,
      },
      {
        blockId: "first",
        guidanceRevision: 1,
        hintIds: [],
        solutionViewed: true,
      },
    ],
  };
  const expected = {
    schemaVersion: 2,
    courseId: "sample",
    courseRevision: 1,
    drafts: [backup.drafts[0], backup.drafts[1]],
    reveals: [
      {
        blockId: "first",
        guidanceRevision: 1,
        hintIds: [],
        solutionViewed: true,
      },
      {
        blockId: "future-block",
        guidanceRevision: 3,
        hintIds: ["a-hint", "z-hint"],
        solutionViewed: false,
      },
    ],
  };

  const encoded = serializeBackup(v2);
  assert.deepEqual(parseBackup(encoded, "sample", 1), {
    status: "valid",
    backup: expected,
  });
  assert.deepEqual(parseBackup(JSON.stringify(v2), "sample", 1), {
    status: "valid",
    backup: expected,
  });
  assert.equal(serializeBackup(expected), encoded);
});

test("version 2 rejects duplicate guidance IDs and reveal identities", () => {
  const v2 = {
    schemaVersion: 2,
    courseId: "sample",
    courseRevision: 1,
    drafts: [],
    reveals: [
      {
        blockId: "first",
        guidanceRevision: 1,
        hintIds: ["identify-input", "identify-input"],
        solutionViewed: false,
      },
    ],
  };
  assert.throws(() => serializeBackup(v2), /duplicate/i);

  const duplicateIdentity = {
    ...v2,
    reveals: [
      { ...v2.reveals[0], hintIds: ["identify-input"] },
      { ...v2.reveals[0], hintIds: ["try-edge"] },
    ],
  };
  assert.throws(() => serializeBackup(duplicateIdentity), /duplicate/i);

  const emptyIdentity = {
    ...v2,
    reveals: [
      {
        blockId: "first",
        guidanceRevision: 1,
        hintIds: [],
        solutionViewed: false,
      },
    ],
  };
  assert.throws(() => serializeBackup(emptyIdentity), /no viewed content/i);

  assert.throws(
    () =>
      serializeBackup({
        ...v2,
        reveals: [
          {
            blockId: "invalid exercise id",
            guidanceRevision: 1,
            hintIds: ["identify-input"],
            solutionViewed: false,
          },
        ],
      }),
    /invalid/i,
  );
});

test("invalid evidence or duplicate IDs cannot enter an exported backup", () => {
  assert.throws(
    () =>
      serializeBackup({
        ...backup,
        drafts: [
          {
            ...backup.drafts[0],
            verification: { passed: true, source: "wrong" },
          },
        ],
      }),
    /verification/i,
  );
  assert.throws(
    () =>
      serializeBackup({
        ...backup,
        drafts: [backup.drafts[0], { ...backup.drafts[1], blockId: "first" }],
      }),
    /duplicate/i,
  );
});

test("conflict-only drafts round-trip without inventing a primary source", () => {
  const conflictOnly = {
    ...backup,
    drafts: [
      {
        blockId: "orphan",
        courseRevision: 1,
        exerciseRevision: 1,
        source: null,
        revision: 0,
        alternatives: [
          {
            source: "recover me",
            courseRevision: 1,
            exerciseRevision: 1,
            expectedRevision: 2,
          },
        ],
      },
    ],
  };
  const encoded = serializeBackup(conflictOnly);
  assert.deepEqual(parseBackup(encoded, "sample", 1), {
    status: "valid",
    backup: conflictOnly,
  });
});

test("inconsistent conflict-only records are rejected", () => {
  const alternative = {
    source: "recover me",
    courseRevision: 1,
    exerciseRevision: 1,
    expectedRevision: 2,
  };
  for (const draft of [
    {
      blockId: "orphan",
      courseRevision: 1,
      exerciseRevision: 1,
      source: null,
      revision: 1,
      alternatives: [alternative],
    },
    {
      blockId: "orphan",
      courseRevision: 1,
      exerciseRevision: 1,
      source: null,
      revision: 0,
      alternatives: [],
    },
    {
      blockId: "orphan",
      courseRevision: 1,
      exerciseRevision: 1,
      source: "invented",
      revision: 0,
      alternatives: [alternative],
    },
    {
      blockId: "orphan",
      courseRevision: 1,
      exerciseRevision: 1,
      source: null,
      revision: 0,
      alternatives: [alternative],
      verification: {
        passed: true,
        source: "recover me",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "synthetic-pass",
      },
    },
  ]) {
    assert.throws(() => serializeBackup({ ...backup, drafts: [draft] }));
  }
});

test("backup envelope retains each draft's actual course revision", () => {
  const mixed = {
    ...backup,
    courseRevision: 2,
    drafts: [backup.drafts[0], { ...backup.drafts[1], courseRevision: 2 }],
  };
  const encoded = serializeBackup(mixed);
  assert.deepEqual(parseBackup(encoded, "sample", 2), {
    status: "valid",
    backup: mixed,
  });
});

test("primary and retained alternative evidence round-trip independently", () => {
  const withTwoEvidence = {
    ...backup,
    drafts: [
      {
        ...backup.drafts[0],
        alternatives: [
          {
            ...backup.drafts[0].alternatives[0],
            verification: {
              passed: true,
              source: "earlier",
              exerciseRevision: 1,
              checkRevision: 2,
              executionKey: "synthetic-earlier",
              evidence: { fixture: "historical-pass" },
            },
          },
        ],
      },
    ],
  };
  const encoded = serializeBackup(withTwoEvidence);
  assert.deepEqual(parseBackup(encoded, "sample", 1), {
    status: "valid",
    backup: withTwoEvidence,
  });
});

test("retained alternative evidence must match its source and exercise", () => {
  const alternative = backup.drafts[0].alternatives[0];
  for (const verification of [
    {
      passed: true,
      source: "another source",
      exerciseRevision: 1,
      checkRevision: 1,
      executionKey: "synthetic-v1",
      evidence: "pass",
    },
    {
      passed: true,
      source: "earlier",
      exerciseRevision: 2,
      checkRevision: 1,
      executionKey: "synthetic-v1",
      evidence: "pass",
    },
  ]) {
    const invalidBackup = {
      ...backup,
      drafts: [
        {
          ...backup.drafts[0],
          alternatives: [{ ...alternative, verification }],
        },
      ],
    };
    assert.throws(() => serializeBackup(invalidBackup), /verification/i);
    assert.deepEqual(parseBackup(JSON.stringify(invalidBackup), "sample", 1), {
      status: "rejected",
      reason: "malformed",
    });
  }
});
