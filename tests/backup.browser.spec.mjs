import { test, expect } from "playwright/test";

test("course backup preview precedes import and preserves competing drafts", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  const outcome = await page.evaluate(async () => {
    const source = await window.demo.newStore("backup-source");
    const target = await window.demo.newStore("backup-target");
    const key = {
      courseId: "sample",
      courseRevision: 1,
      blockId: "first",
      exerciseRevision: 1,
    };
    await source.saveDraft({
      ...key,
      source: "remote",
      expectedRevision: 0,
      verification: {
        passed: true,
        source: "remote",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "synthetic-pass",
      },
    });
    await source.saveDraft({
      ...key,
      blockId: "future-block",
      source: "unknown ID",
      expectedRevision: 0,
    });
    const raw = await source.exportCourseBackup("sample", 1);

    await target.saveDraft({
      ...key,
      source: "local",
      expectedRevision: 0,
      verification: {
        passed: true,
        source: "local",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: { fixture: "local-pass" },
      },
    });
    const preview = await target.previewCourseImport(raw, {
      courseId: "sample",
      courseRevision: 1,
      knownBlockIds: ["first", "second"],
    });
    const before = await target.loadDraft("sample", "first");
    const applied = await target.applyCourseImport(preview);
    const first = await target.loadDraft("sample", "first");
    const unknown = await target.loadDraft("sample", "future-block");
    const reexported = JSON.parse(await target.exportCourseBackup("sample", 1));
    source.close();
    target.close();
    return { preview, before, applied, first, unknown, reexported };
  });

  expect(outcome.preview).toMatchObject({
    status: "ready",
    existingIds: ["first"],
    additions: ["future-block"],
    unknownIds: ["future-block"],
  });
  expect(outcome.preview.incoming).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        blockId: "first",
        hasPrimarySource: true,
        alternativeCount: 0,
      }),
      expect.objectContaining({
        blockId: "future-block",
        hasPrimarySource: true,
        alternativeCount: 0,
      }),
    ]),
  );
  expect(outcome.before).toMatchObject({ source: "local", revision: 1 });
  expect(outcome.applied).toMatchObject({ status: "applied" });
  expect(outcome.first).toMatchObject({
    source: "remote",
    verification: { source: "remote", evidence: "synthetic-pass" },
  });
  expect(outcome.first.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "local",
        verification: expect.objectContaining({
          evidence: { fixture: "local-pass" },
        }),
      }),
    ]),
  );
  expect(outcome.unknown).toMatchObject({ source: "unknown ID" });
  expect(outcome.reexported.drafts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        blockId: "future-block",
        source: "unknown ID",
      }),
    ]),
  );
});

test("changed drafts after preview prevent every import write", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  const outcome = await page.evaluate(async () => {
    const source = await window.demo.newStore("stale-preview-source");
    const target = await window.demo.newStore("stale-preview-target");
    const key = {
      courseId: "sample",
      courseRevision: 1,
      blockId: "first",
      exerciseRevision: 1,
    };
    await source.saveDraft({ ...key, source: "remote", expectedRevision: 0 });
    await source.saveDraft({
      ...key,
      blockId: "future-block",
      source: "new entry",
      expectedRevision: 0,
    });
    const raw = await source.exportCourseBackup("sample", 1);
    await target.saveDraft({ ...key, source: "local", expectedRevision: 0 });
    const preview = await target.previewCourseImport(raw, {
      courseId: "sample",
      courseRevision: 1,
      knownBlockIds: ["first", "second"],
    });
    await target.saveDraft({
      ...key,
      source: "new local",
      expectedRevision: 1,
    });
    const applied = await target.applyCourseImport(preview);
    const first = await target.loadDraft("sample", "first");
    const unknown = await target.loadDraft("sample", "future-block");
    source.close();
    target.close();
    return { preview, applied, first, unknown };
  });

  expect(outcome.preview).toMatchObject({ status: "ready" });
  expect(outcome.applied).toMatchObject({ status: "stale-preview" });
  expect(outcome.first).toMatchObject({ source: "new local", revision: 2 });
  expect(outcome.unknown).toBeNull();
});

test("v2 import unions a reveal made after preview with incoming guidance", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const outcome = await page.evaluate(async () => {
    const source = await window.demo.newStore("guidance-union-source");
    const target = await window.demo.newStore("guidance-union-target");
    const identity = {
      courseId: "sample",
      blockId: "first",
      guidanceRevision: 7,
    };
    await source.revealGuidance({ ...identity, hintId: "incoming-hint" });
    const raw = await source.exportCourseBackup("sample", 1);
    await target.revealGuidance({ ...identity, hintId: "earlier-hint" });
    const preview = await target.previewCourseImport(raw, {
      courseId: "sample",
      courseRevision: 1,
      knownBlockIds: ["first"],
    });
    await target.revealGuidance({ ...identity, solutionViewed: true });
    const applied = await target.applyCourseImport(preview);
    const reveal = await target.loadGuidanceReveal(identity);
    source.close();
    target.close();
    return { preview, applied, reveal };
  });
  expect(outcome.preview).toMatchObject({ status: "ready" });
  expect(outcome.applied).toEqual({ status: "applied" });
  expect(outcome.reveal).toMatchObject({
    hintIds: ["earlier-hint", "incoming-hint"],
    solutionViewed: true,
  });
});

test("a stale draft rejects both incoming draft and guidance writes", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const outcome = await page.evaluate(async () => {
    const source = await window.demo.newStore("guidance-stale-source");
    const target = await window.demo.newStore("guidance-stale-target");
    const identity = {
      courseId: "sample",
      blockId: "first",
      guidanceRevision: 7,
    };
    const draft = {
      courseId: "sample",
      courseRevision: 1,
      blockId: "first",
      exerciseRevision: 1,
    };
    await source.saveDraft({
      ...draft,
      source: "incoming",
      expectedRevision: 0,
    });
    await source.revealGuidance({ ...identity, hintId: "incoming-hint" });
    const raw = await source.exportCourseBackup("sample", 1);
    await target.saveDraft({ ...draft, source: "local", expectedRevision: 0 });
    const preview = await target.previewCourseImport(raw, {
      courseId: "sample",
      courseRevision: 1,
      knownBlockIds: ["first"],
    });
    await target.saveDraft({
      ...draft,
      source: "new-local",
      expectedRevision: 1,
    });
    const applied = await target.applyCourseImport(preview);
    const afterDraft = await target.loadDraft("sample", "first");
    const afterReveal = await target.loadGuidanceReveal(identity);
    source.close();
    target.close();
    return { preview, applied, afterDraft, afterReveal };
  });
  expect(outcome.preview).toMatchObject({ status: "ready" });
  expect(outcome.applied).toEqual({ status: "stale-preview" });
  expect(outcome.afterDraft).toMatchObject({ source: "new-local" });
  expect(outcome.afterReveal).toBeNull();
});

test("invalid backup previews leave existing progress unchanged", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const outcome = await page.evaluate(async () => {
    const store = await window.demo.newStore("invalid-preview-target");
    await store.saveDraft({
      courseId: "sample",
      courseRevision: 1,
      blockId: "first",
      exerciseRevision: 1,
      source: "keep local",
      expectedRevision: 0,
    });
    const options = {
      courseId: "sample",
      courseRevision: 1,
      knownBlockIds: ["first"],
    };
    const previews = [];
    previews.push(await store.previewCourseImport("{", options));
    previews.push(
      await store.previewCourseImport(
        JSON.stringify({
          schemaVersion: 3,
          courseId: "sample",
          courseRevision: 1,
          drafts: [],
        }),
        options,
      ),
    );
    previews.push(
      await store.previewCourseImport(
        JSON.stringify({
          schemaVersion: 1,
          courseId: "other",
          courseRevision: 1,
          drafts: [],
        }),
        options,
      ),
    );
    previews.push(
      await store.previewCourseImport("x".repeat(8 * 1024 * 1024 + 1), options),
    );
    const after = await store.loadDraft("sample", "first");
    store.close();
    return { previews, after };
  });
  expect(outcome.previews).toMatchObject([
    { status: "rejected", reason: "malformed" },
    { status: "rejected", reason: "newer-schema" },
    { status: "rejected", reason: "wrong-course" },
    { status: "rejected", reason: "oversized" },
  ]);
  expect(outcome.after).toMatchObject({ source: "keep local", revision: 1 });
});

test("mixed-release and conflict-only records survive export import re-export", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  const outcome = await page.evaluate(async () => {
    const source = await window.demo.newStore("mixed-backup-source");
    const target = await window.demo.newStore("mixed-backup-target");
    await source.saveDraft({
      courseId: "sample",
      courseRevision: 1,
      blockId: "older",
      exerciseRevision: 1,
      source: "older course work",
      expectedRevision: 0,
      verification: {
        passed: true,
        source: "older course work",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "synthetic-pass",
      },
    });
    await source.saveDraft({
      courseId: "sample",
      courseRevision: 2,
      blockId: "orphan",
      exerciseRevision: 2,
      source: "recover me",
      expectedRevision: 4,
    });
    const raw = await source.exportCourseBackup("sample", 2);
    const preview = await target.previewCourseImport(raw, {
      courseId: "sample",
      courseRevision: 2,
      knownBlockIds: ["older", "orphan"],
    });
    const applied = await target.applyCourseImport(preview);
    const reexported = await target.exportCourseBackup("sample", 2);
    const older = await target.loadDraft("sample", "older");
    const orphan = await target.loadDraft("sample", "orphan");
    source.close();
    target.close();
    return {
      preview,
      applied,
      original: JSON.parse(raw),
      reexported: JSON.parse(reexported),
      older,
      orphan,
    };
  });

  expect(outcome.preview).toMatchObject({ status: "ready" });
  expect(outcome.applied).toMatchObject({ status: "applied" });
  expect(outcome.reexported).toEqual(outcome.original);
  expect(outcome.older).toMatchObject({
    courseRevision: 1,
    source: "older course work",
    verification: { source: "older course work", evidence: "synthetic-pass" },
  });
  expect(outcome.orphan).toMatchObject({
    courseRevision: 2,
    source: null,
    revision: 0,
    alternatives: [
      {
        source: "recover me",
        courseRevision: 2,
        exerciseRevision: 2,
        expectedRevision: 4,
      },
    ],
  });
});
