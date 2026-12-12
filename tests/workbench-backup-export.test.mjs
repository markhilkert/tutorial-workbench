import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBackup, serializeBackup } from "../src/progress/backup.ts";
import {
  createCurrentDraftRecoveryBackup,
  overlayCurrentDraftBackup,
} from "../src/workbench/backupExport.ts";

const originalVerification = {
  passed: true,
  source: "verified A",
  exerciseRevision: 1,
  checkRevision: 1,
  executionKey: "synthetic-v1",
  evidence: { fixture: "original pass" },
};

function makeBackupDraft() {
  return {
    blockId: "first",
    courseRevision: 1,
    exerciseRevision: 1,
    source: "verified A",
    revision: 3,
    alternatives: [],
    verification: originalVerification,
  };
}

function makeBackup(draft = makeBackupDraft()) {
  return {
    schemaVersion: 1,
    courseId: "sample",
    courseRevision: 2,
    drafts: [draft],
  };
}

function makeSnapshot(verificationDisposition, verification) {
  return {
    blockId: "first",
    courseRevision: 2,
    exerciseRevision: 1,
    source: "verified A",
    generation: 2,
    verificationDisposition,
    verification,
  };
}

test("invalidated edit and revert stays unverified in limited recovery export", () => {
  const backup = createCurrentDraftRecoveryBackup(
    "sample",
    2,
    makeSnapshot("invalidated", undefined),
    makeBackupDraft(),
    [
      {
        blockId: "first",
        guidanceRevision: 2,
        hintIds: ["identify-input"],
        solutionViewed: true,
      },
    ],
  );
  const parsed = parseBackup(serializeBackup(backup), "sample", 2);

  assert.equal(parsed.status, "valid");
  if (parsed.status !== "valid") return;
  const [draft] = parsed.backup.drafts;
  assert.equal(parsed.backup.schemaVersion, 2);
  assert.deepEqual(parsed.backup.reveals, [
    {
      blockId: "first",
      guidanceRevision: 2,
      hintIds: ["identify-input"],
      solutionViewed: true,
    },
  ]);
  assert.equal(draft.source, "verified A");
  assert.equal(draft.courseRevision, 2);
  assert.equal(draft.verification, undefined);
  assert.deepEqual(draft.alternatives, [
    {
      source: "verified A",
      courseRevision: 1,
      exerciseRevision: 1,
      expectedRevision: 3,
      verification: originalVerification,
    },
  ]);
});

test("untouched historical export keeps its original release and verification", () => {
  const backup = makeBackup();
  const exported = overlayCurrentDraftBackup(
    backup,
    makeSnapshot("unchanged", undefined),
  );

  assert.equal(exported.drafts[0], backup.drafts[0]);
  assert.equal(exported.schemaVersion, 2);
  assert.equal(exported.drafts[0].courseRevision, 1);
  assert.deepEqual(exported.drafts[0].verification, originalVerification);
});

test("current reveals union with historical v2 records on full export", () => {
  const backup = {
    ...makeBackup(),
    schemaVersion: 2,
    reveals: [
      {
        blockId: "retired-block",
        guidanceRevision: 4,
        hintIds: ["old-hint"],
        solutionViewed: false,
      },
      {
        blockId: "first",
        guidanceRevision: 2,
        hintIds: ["identify-input"],
        solutionViewed: false,
      },
    ],
  };
  const exported = overlayCurrentDraftBackup(
    backup,
    makeSnapshot("unchanged", undefined),
    [
      {
        blockId: "first",
        guidanceRevision: 2,
        hintIds: ["try-edge", "identify-input"],
        solutionViewed: true,
      },
    ],
  );

  assert.deepEqual(exported.reveals, [
    {
      blockId: "first",
      guidanceRevision: 2,
      hintIds: ["identify-input", "try-edge"],
      solutionViewed: true,
    },
    {
      blockId: "retired-block",
      guidanceRevision: 4,
      hintIds: ["old-hint"],
      solutionViewed: false,
    },
  ]);
});

test("full and partial exports include retained reveals from every chapter", () => {
  const retainedReveals = [
    {
      blockId: "first",
      guidanceRevision: 2,
      hintIds: ["identify-input"],
      solutionViewed: false,
    },
    {
      blockId: "retired-block",
      guidanceRevision: 4,
      hintIds: ["old-hint"],
      solutionViewed: true,
    },
  ];

  const full = overlayCurrentDraftBackup(
    makeBackup(),
    makeSnapshot("unchanged", undefined),
    retainedReveals,
  );
  const partial = createCurrentDraftRecoveryBackup(
    "sample",
    2,
    makeSnapshot("invalidated", undefined),
    makeBackupDraft(),
    retainedReveals,
  );

  assert.deepEqual(full.reveals, retainedReveals);
  assert.deepEqual(partial.reveals, retainedReveals);
  assert.equal(partial.drafts.length, 1);
});

test("a new check on unchanged source keeps the older pass as evidence", () => {
  const currentVerification = {
    ...originalVerification,
    checkRevision: 2,
    evidence: { fixture: "new pass" },
  };
  const exported = overlayCurrentDraftBackup(
    makeBackup(),
    makeSnapshot("checked", currentVerification),
  );

  assert.equal(exported.drafts[0].courseRevision, 2);
  assert.deepEqual(exported.drafts[0].verification, currentVerification);
  assert.deepEqual(
    exported.drafts[0].alternatives[0].verification,
    originalVerification,
  );
});
