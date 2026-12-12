import assert from "node:assert/strict";
import { test } from "node:test";
import { openBrowserStore } from "../src/progress/browserStore.ts";
import { parseBackup, serializeBackup } from "../src/progress/backup.ts";

function createMemoryIndexedDb() {
  const recordsByStore = new Map();
  const transactions = [];
  const stores = new Set();
  let nextPutError;
  const database = {
    objectStoreNames: { contains: (name) => stores.has(name) },
    createObjectStore(name) {
      stores.add(name);
      recordsByStore.set(name, new Map());
    },
    close() {},
    onversionchange: null,
  };

  database.transaction = (_storeNames, mode) => {
    const transaction = {
      mode,
      error: null,
      oncomplete: null,
      onerror: null,
      onabort: null,
      operations: [],
      abort() {
        queueMicrotask(() => transaction.onabort?.());
      },
    };
    let pendingRequests = 0;
    let completionQueued = false;

    function enqueue(request, operation) {
      pendingRequests += 1;
      queueMicrotask(() => {
        try {
          request.result = operation();
          request.onsuccess?.();
        } catch (error) {
          transaction.error = error;
          transaction.onabort?.();
        }
        pendingRequests -= 1;
        if (pendingRequests === 0 && !completionQueued) {
          completionQueued = true;
          queueMicrotask(() => {
            completionQueued = false;
            if (pendingRequests === 0) transaction.oncomplete?.();
          });
        }
      });
      return request;
    }

    transaction.objectStore = (name) => {
      const records = recordsByStore.get(name);
      return {
        get(key) {
          transaction.operations.push("get");
          return enqueue({ onsuccess: null }, () => {
            const encodedKey = JSON.stringify(key);
            return records.has(encodedKey)
              ? structuredClone(records.get(encodedKey))
              : undefined;
          });
        },
        getAll() {
          transaction.operations.push("getAll");
          return enqueue({ onsuccess: null }, () =>
            [...records.values()].map((record) => structuredClone(record)),
          );
        },
        put(value, key) {
          transaction.operations.push("put");
          if (nextPutError) {
            const error = nextPutError;
            nextPutError = undefined;
            throw error;
          }
          return enqueue({ onsuccess: null }, () => {
            records.set(JSON.stringify(key), structuredClone(value));
            return key;
          });
        },
      };
    };
    transactions.push(transaction);
    return transaction;
  };

  const indexedDB = {
    open() {
      const request = {
        result: database,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
      };
      queueMicrotask(() => {
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };

  return {
    indexedDB,
    transactions,
    seedRecord(courseId, blockId, record) {
      let records = recordsByStore.get("records");
      if (!records) {
        records = new Map();
        recordsByStore.set("records", records);
        stores.add("records");
      }
      records.set(
        JSON.stringify([courseId, blockId]),
        structuredClone(record),
      );
    },
    failNextPut(error) {
      nextPutError = error;
    },
  };
}

test("opens database version 2 with separate record and guidance stores", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const stores = new Set();
  let openArguments;
  let closeCount = 0;
  let request;
  const database = {
    objectStoreNames: {
      contains: (name) => stores.has(name),
    },
    createObjectStore: (name) => stores.add(name),
    close: () => closeCount++,
    onversionchange: null,
  };

  globalThis.indexedDB = {
    open(...args) {
      openArguments = args;
      request = { result: database, error: null };
      queueMicrotask(() => {
        request.onupgradeneeded();
        request.onsuccess();
      });
      return request;
    },
  };

  try {
    const store = await openBrowserStore({ databaseName: "sample-progress" });
    assert.deepEqual(openArguments, ["sample-progress", 2]);
    assert.deepEqual([...stores], ["records", "guidance"]);
    assert.equal(typeof database.onversionchange, "function");
    store.close();
    assert.equal(closeCount, 1);
  } finally {
    globalThis.indexedDB = originalIndexedDB;
  }
});

test("a blocked upgrade times out and closes a late successful connection", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let timeoutCallback;
  let closeCount = 0;
  const database = {
    objectStoreNames: { contains: () => true },
    createObjectStore() {},
    close() {
      closeCount += 1;
    },
    onversionchange: null,
  };
  const request = {
    result: database,
    error: null,
    onupgradeneeded: null,
    onblocked: null,
    onerror: null,
    onsuccess: null,
  };
  globalThis.indexedDB = { open: () => request };
  globalThis.setTimeout = (callback) => {
    timeoutCallback = callback;
    return 1;
  };
  globalThis.clearTimeout = () => {};

  try {
    const opening = openBrowserStore({ databaseName: "blocked-progress" });
    request.onblocked?.(new Event("blocked"));
    assert.equal(typeof timeoutCallback, "function");
    timeoutCallback();
    await assert.rejects(
      opening,
      /close older tutorial tabs and reload this reader/i,
    );

    request.onsuccess?.();
    assert.equal(closeCount, 1);
  } finally {
    globalThis.indexedDB = originalIndexedDB;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test("a version change closes storage and notifies the reader callback", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const stores = new Set();
  let closeCount = 0;
  const database = {
    objectStoreNames: { contains: (name) => stores.has(name) },
    createObjectStore: (name) => stores.add(name),
    close: () => closeCount++,
    onversionchange: null,
  };
  let request;
  globalThis.indexedDB = {
    open() {
      request = { result: database, error: null };
      queueMicrotask(() => {
        request.onupgradeneeded();
        request.onsuccess();
      });
      return request;
    },
  };

  try {
    const versions = [];
    const store = await openBrowserStore({
      databaseName: "version-change-progress",
      onVersionChange: (newVersion) => versions.push(newVersion),
    });
    database.onversionchange?.({ newVersion: 3 });

    assert.deepEqual(versions, [3]);
    assert.equal(closeCount, 1);
    store.close();
  } finally {
    globalThis.indexedDB = originalIndexedDB;
  }
});

test("a version 1 draft record survives the upgrade to database version 2", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const fake = createMemoryIndexedDb();
  fake.seedRecord("sample", "sum", {
    formatVersion: 1,
    courseId: "sample",
    courseRevision: 1,
    blockId: "sum",
    exerciseRevision: 1,
    source: "saved before upgrade",
    revision: 3,
    alternatives: [],
  });
  globalThis.indexedDB = fake.indexedDB;

  try {
    const store = await openBrowserStore({ databaseName: "upgrade-progress" });
    assert.equal(
      (await store.loadDraft("sample", "sum"))?.source,
      "saved before upgrade",
    );
    assert.deepEqual(
      await store.loadGuidanceReveal({
        courseId: "sample",
        blockId: "sum",
        guidanceRevision: 1,
      }),
      null,
    );
    store.close();
  } finally {
    globalThis.indexedDB = originalIndexedDB;
  }
});

test("rejects when IndexedDB is unavailable", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  Reflect.deleteProperty(globalThis, "indexedDB");

  try {
    await assert.rejects(
      openBrowserStore({ databaseName: "sample-progress" }),
      /IndexedDB is unavailable/,
    );
  } finally {
    if (originalIndexedDB !== undefined) {
      globalThis.indexedDB = originalIndexedDB;
    }
  }
});

test("uses a readwrite compare-and-save transaction and isolates course drafts", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const fake = createMemoryIndexedDb();
  globalThis.indexedDB = fake.indexedDB;

  try {
    const store = await openBrowserStore({ databaseName: "sample-progress" });
    const draft = {
      courseId: "sample",
      courseRevision: 1,
      blockId: "first",
      exerciseRevision: 1,
      source: "alpha",
      expectedRevision: 0,
    };
    const firstSave = await store.saveDraft(draft);
    const staleSave = await store.saveDraft({
      ...draft,
      source: "beta",
    });
    const restored = await store.loadDraft("sample", "first");
    const otherCourseSave = await store.saveDraft({
      ...draft,
      courseId: "other-course",
    });
    const otherCourseDraft = await store.loadDraft("other-course", "first");

    assert.deepEqual(firstSave, { status: "saved", revision: 1 });
    assert.deepEqual(staleSave, { status: "conflict", currentRevision: 1 });
    assert.equal(restored?.formatVersion, 1);
    assert.equal(restored?.source, "alpha");
    assert.deepEqual(restored?.alternatives, [
      {
        source: "beta",
        courseRevision: 1,
        exerciseRevision: 1,
        expectedRevision: 0,
      },
    ]);
    assert.deepEqual(otherCourseSave, { status: "saved", revision: 1 });
    assert.equal(otherCourseDraft?.source, "alpha");
    assert.equal(fake.transactions[0].mode, "readwrite");
    assert.deepEqual(fake.transactions[0].operations, ["get", "put"]);
    assert.equal(fake.transactions[1].mode, "readwrite");
    assert.deepEqual(fake.transactions[1].operations, ["get", "put"]);
    assert.equal(fake.transactions[2].mode, "readonly");
    store.close();
  } finally {
    globalThis.indexedDB = originalIndexedDB;
  }
});

test("guidance reveals are keyed by course, block and guidance revision", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const fake = createMemoryIndexedDb();
  globalThis.indexedDB = fake.indexedDB;

  try {
    const store = await openBrowserStore({ databaseName: "guidance-progress" });
    const identity = {
      courseId: "sample",
      blockId: "sum",
      guidanceRevision: 1,
    };

    assert.equal(await store.loadGuidanceReveal(identity), null);
    await store.revealGuidance({ ...identity, hintId: "identify-input" });
    await store.revealGuidance({ ...identity, hintId: "try-edge" });
    await store.revealGuidance({ ...identity, solutionViewed: true });

    assert.deepEqual(await store.loadGuidanceReveal(identity), {
      formatVersion: 1,
      ...identity,
      hintIds: ["identify-input", "try-edge"],
      solutionViewed: true,
    });
    assert.equal(
      await store.loadGuidanceReveal({ ...identity, guidanceRevision: 2 }),
      null,
    );
    assert.equal(
      await store.loadGuidanceReveal({ ...identity, blockId: "other" }),
      null,
    );
    assert.equal(
      await store.loadGuidanceReveal({ ...identity, courseId: "other" }),
      null,
    );
    store.close();
  } finally {
    globalThis.indexedDB = originalIndexedDB;
  }
});

test("course export includes stored guidance reveals and keeps unknown revisions", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const fake = createMemoryIndexedDb();
  globalThis.indexedDB = fake.indexedDB;

  try {
    const store = await openBrowserStore({ databaseName: "guidance-export" });
    await store.saveDraft({
      courseId: "sample",
      courseRevision: 1,
      blockId: "sum",
      exerciseRevision: 1,
      source: "saved source",
      expectedRevision: 0,
    });
    await store.revealGuidance({
      courseId: "sample",
      blockId: "sum",
      guidanceRevision: 2,
      hintId: "identify-input",
    });
    await store.revealGuidance({
      courseId: "sample",
      blockId: "retired-block",
      guidanceRevision: 4,
      solutionViewed: true,
    });
    await store.revealGuidance({
      courseId: "other-course",
      blockId: "sum",
      guidanceRevision: 2,
      solutionViewed: true,
    });

    const parsed = parseBackup(
      await store.exportCourseBackup("sample", 1),
      "sample",
      1,
    );
    assert.equal(parsed.status, "valid");
    if (parsed.status !== "valid") return;
    assert.equal(parsed.backup.schemaVersion, 2);
    assert.equal(parsed.backup.drafts[0].source, "saved source");
    assert.deepEqual(parsed.backup.reveals, [
      {
        blockId: "retired-block",
        guidanceRevision: 4,
        hintIds: [],
        solutionViewed: true,
      },
      {
        blockId: "sum",
        guidanceRevision: 2,
        hintIds: ["identify-input"],
        solutionViewed: false,
      },
    ]);
    store.close();
  } finally {
    globalThis.indexedDB = originalIndexedDB;
  }
});

test("v1 import keeps guidance reveals already saved in this browser", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const fake = createMemoryIndexedDb();
  globalThis.indexedDB = fake.indexedDB;

  try {
    const store = await openBrowserStore({ databaseName: "v1-import-guidance" });
    await store.saveDraft({
      courseId: "sample",
      courseRevision: 1,
      blockId: "sum",
      exerciseRevision: 1,
      source: "local",
      expectedRevision: 0,
    });
    await store.revealGuidance({
      courseId: "sample",
      blockId: "sum",
      guidanceRevision: 2,
      hintId: "identify-input",
    });
    const raw = serializeBackup({
      schemaVersion: 1,
      courseId: "sample",
      courseRevision: 1,
      drafts: [
        {
          blockId: "sum",
          courseRevision: 1,
          exerciseRevision: 1,
          source: "incoming",
          revision: 1,
          alternatives: [],
        },
      ],
    });
    const preview = await store.previewCourseImport(raw, {
      courseId: "sample",
      courseRevision: 1,
      knownBlockIds: ["sum"],
    });

    assert.equal(preview.status, "ready");
    if (preview.status !== "ready") return;
    assert.deepEqual(preview.incomingGuidance, []);
    assert.deepEqual(await store.applyCourseImport(preview), {
      status: "applied",
    });
    assert.equal((await store.loadDraft("sample", "sum"))?.source, "incoming");
    assert.deepEqual(
      await store.loadGuidanceReveal({
        courseId: "sample",
        blockId: "sum",
        guidanceRevision: 2,
      }),
      {
        formatVersion: 1,
        courseId: "sample",
        blockId: "sum",
        guidanceRevision: 2,
        hintIds: ["identify-input"],
        solutionViewed: false,
      },
    );
    store.close();
  } finally {
    globalThis.indexedDB = originalIndexedDB;
  }
});

test("v2 import unions concurrent and historical guidance with imported drafts", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const fake = createMemoryIndexedDb();
  globalThis.indexedDB = fake.indexedDB;

  try {
    const store = await openBrowserStore({ databaseName: "v2-import-union" });
    await store.saveDraft({
      courseId: "sample",
      courseRevision: 1,
      blockId: "sum",
      exerciseRevision: 1,
      source: "local",
      expectedRevision: 0,
    });
    await store.revealGuidance({
      courseId: "sample",
      blockId: "sum",
      guidanceRevision: 2,
      hintId: "earlier-hint",
    });
    const raw = serializeBackup({
      schemaVersion: 2,
      courseId: "sample",
      courseRevision: 1,
      drafts: [
        {
          blockId: "sum",
          courseRevision: 1,
          exerciseRevision: 1,
          source: "incoming",
          revision: 1,
          alternatives: [],
        },
      ],
      reveals: [
        {
          blockId: "sum",
          guidanceRevision: 2,
          hintIds: ["incoming-hint"],
          solutionViewed: false,
        },
        {
          blockId: "retired-block",
          guidanceRevision: 4,
          hintIds: ["historical-hint"],
          solutionViewed: false,
        },
      ],
    });
    const preview = await store.previewCourseImport(raw, {
      courseId: "sample",
      courseRevision: 1,
      knownBlockIds: ["sum"],
    });

    assert.equal(preview.status, "ready");
    if (preview.status !== "ready") return;
    assert.deepEqual(preview.incomingGuidance, [
      {
        blockId: "retired-block",
        guidanceRevision: 4,
        hintIds: ["historical-hint"],
        solutionViewed: false,
        unknownToCourse: true,
      },
      {
        blockId: "sum",
        guidanceRevision: 2,
        hintIds: ["incoming-hint"],
        solutionViewed: false,
        unknownToCourse: false,
      },
    ]);
    await store.revealGuidance({
      courseId: "sample",
      blockId: "sum",
      guidanceRevision: 2,
      solutionViewed: true,
    });
    assert.deepEqual(await store.applyCourseImport(preview), {
      status: "applied",
    });
    assert.equal((await store.loadDraft("sample", "sum"))?.source, "incoming");
    assert.deepEqual(await store.loadGuidanceReveal({
      courseId: "sample",
      blockId: "sum",
      guidanceRevision: 2,
    }), {
      formatVersion: 1,
      courseId: "sample",
      blockId: "sum",
      guidanceRevision: 2,
      hintIds: ["earlier-hint", "incoming-hint"],
      solutionViewed: true,
    });
    assert.deepEqual(await store.loadGuidanceReveal({
      courseId: "sample",
      blockId: "retired-block",
      guidanceRevision: 4,
    }), {
      formatVersion: 1,
      courseId: "sample",
      blockId: "retired-block",
      guidanceRevision: 4,
      hintIds: ["historical-hint"],
      solutionViewed: false,
    });
    assert.equal(
      JSON.parse(await store.exportCourseBackup("sample", 1)).schemaVersion,
      2,
    );
    store.close();
  } finally {
    globalThis.indexedDB = originalIndexedDB;
  }
});

test("a stale draft rejects a combined v2 draft and reveal import", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const fake = createMemoryIndexedDb();
  globalThis.indexedDB = fake.indexedDB;

  try {
    const store = await openBrowserStore({ databaseName: "v2-import-stale" });
    const draft = {
      courseId: "sample",
      courseRevision: 1,
      blockId: "sum",
      exerciseRevision: 1,
    };
    await store.saveDraft({ ...draft, source: "local", expectedRevision: 0 });
    const raw = serializeBackup({
      schemaVersion: 2,
      courseId: "sample",
      courseRevision: 1,
      drafts: [
        {
          blockId: "sum",
          courseRevision: 1,
          exerciseRevision: 1,
          source: "incoming",
          revision: 1,
          alternatives: [],
        },
      ],
      reveals: [
        {
          blockId: "sum",
          guidanceRevision: 2,
          hintIds: ["incoming-hint"],
          solutionViewed: false,
        },
      ],
    });
    const preview = await store.previewCourseImport(raw, {
      courseId: "sample",
      courseRevision: 1,
      knownBlockIds: ["sum"],
    });
    assert.equal(preview.status, "ready");
    if (preview.status !== "ready") return;
    await store.saveDraft({
      ...draft,
      source: "new local",
      expectedRevision: 1,
    });

    assert.deepEqual(await store.applyCourseImport(preview), {
      status: "stale-preview",
    });
    assert.equal((await store.loadDraft("sample", "sum"))?.source, "new local");
    assert.equal(
      await store.loadGuidanceReveal({
        courseId: "sample",
        blockId: "sum",
        guidanceRevision: 2,
      }),
      null,
    );
    store.close();
  } finally {
    globalThis.indexedDB = originalIndexedDB;
  }
});

test(
  "stages alternatives with their base revision while preserving the current primary",
  async () => {
    const originalIndexedDB = globalThis.indexedDB;
    const fake = createMemoryIndexedDb();
    globalThis.indexedDB = fake.indexedDB;

    try {
      const store = await openBrowserStore({
        databaseName: "stage-alternative-progress",
      });
      const key = {
        courseId: "sample",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
      };
      const primaryVerification = (source, evidence) => ({
        passed: true,
        source,
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence,
      });
      await store.saveDraft({
        ...key,
        source: "primary 1",
        expectedRevision: 0,
        verification: primaryVerification("primary 1", "pass 1"),
      });
      await store.saveDraft({
        ...key,
        source: "retained alternative",
        expectedRevision: 0,
      });
      for (let revision = 1; revision < 5; revision += 1) {
        await store.saveDraft({
          ...key,
          source: `primary ${revision + 1}`,
          expectedRevision: revision,
          verification: primaryVerification(
            `primary ${revision + 1}`,
            `pass ${revision + 1}`,
          ),
        });
      }

      const candidate = {
        ...key,
        source: "editor based on revision 2",
        baseRevision: 2,
        verification: primaryVerification(
          "editor based on revision 2",
          "candidate pass",
        ),
      };
      await store.stageDraftAlternative(candidate);
      await store.stageDraftAlternative(candidate);
      const stored = await store.loadDraft("sample", "first");

      assert.equal(stored?.source, "primary 5");
      assert.equal(stored?.revision, 5);
      assert.equal(stored?.verification?.evidence, "pass 5");
      assert.deepEqual(stored?.alternatives, [
        {
          source: "retained alternative",
          courseRevision: 1,
          exerciseRevision: 1,
          expectedRevision: 0,
        },
        {
          source: "editor based on revision 2",
          courseRevision: 1,
          exerciseRevision: 1,
          expectedRevision: 2,
          verification: primaryVerification(
            "editor based on revision 2",
            "candidate pass",
          ),
        },
      ]);
      const stagingTransaction = fake.transactions[6];
      assert.equal(stagingTransaction.mode, "readwrite");
      assert.deepEqual(stagingTransaction.operations, ["get", "put"]);
      store.close();
    } finally {
      globalThis.indexedDB = originalIndexedDB;
    }
  },
);

test(
  "staging an alternative in an empty store creates a conflict-only record",
  async () => {
    const originalIndexedDB = globalThis.indexedDB;
    const fake = createMemoryIndexedDb();
    globalThis.indexedDB = fake.indexedDB;

    try {
      const store = await openBrowserStore({
        databaseName: "stage-empty-alternative-progress",
      });
      const candidate = {
        courseId: "sample",
        courseRevision: 3,
        blockId: "first",
        exerciseRevision: 4,
        source: "recoverable source",
        baseRevision: 2,
      };
      await store.stageDraftAlternative(candidate);
      const secondCandidate = {
        ...candidate,
        source: "second recoverable source",
        baseRevision: 5,
      };
      await store.stageDraftAlternative(secondCandidate);
      await store.stageDraftAlternative(secondCandidate);
      const stored = await store.loadDraft("sample", "first");

      assert.equal(stored?.source, null);
      assert.equal(stored?.revision, 0);
      assert.deepEqual(stored?.alternatives, [
        {
          source: "recoverable source",
          courseRevision: 3,
          exerciseRevision: 4,
          expectedRevision: 2,
        },
        {
          source: "second recoverable source",
          courseRevision: 3,
          exerciseRevision: 4,
          expectedRevision: 5,
        },
      ]);
      store.close();
    } finally {
      globalThis.indexedDB = originalIndexedDB;
    }
  },
);

test(
  "rejects invalid stage metadata and verification before writing",
  async () => {
    const originalIndexedDB = globalThis.indexedDB;
    const fake = createMemoryIndexedDb();
    globalThis.indexedDB = fake.indexedDB;

    try {
      const store = await openBrowserStore({
        databaseName: "invalid-stage-alternative-progress",
      });
      const candidate = {
        courseId: "sample",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        source: "alpha",
        baseRevision: 0,
      };

      await assert.rejects(
        store.stageDraftAlternative({ ...candidate, baseRevision: -1 }),
        /Invalid browser draft alternative input/,
      );
      await assert.rejects(
        store.stageDraftAlternative({
          ...candidate,
          verification: {
            passed: true,
            source: "alpha",
            exerciseRevision: 1,
            checkRevision: 1,
            executionKey: "synthetic-v1",
            evidence: 1n,
          },
        }),
        /JSON values/,
      );
      assert.equal(fake.transactions.length, 0);
      assert.equal(await store.loadDraft("sample", "first"), null);
      store.close();
    } finally {
      globalThis.indexedDB = originalIndexedDB;
    }
  },
);

test("local verification records can exceed the backup transport size limit", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const fake = createMemoryIndexedDb();
  globalThis.indexedDB = fake.indexedDB;

  try {
    const store = await openBrowserStore({ databaseName: "large-local-progress" });
    const evidence = "e".repeat(8 * 1024 * 1024 + 1);
    const verification = {
      passed: true,
      source: "alpha",
      exerciseRevision: 1,
      checkRevision: 1,
      executionKey: "synthetic-v1",
      evidence,
    };
    const saved = await store.saveDraft({
      courseId: "sample",
      courseRevision: 1,
      blockId: "large",
      exerciseRevision: 1,
      source: "alpha",
      expectedRevision: 0,
      verification,
    });
    const restored = await store.loadDraft("sample", "large");

    assert.deepEqual(saved, { status: "saved", revision: 1 });
    assert.equal(restored?.verification?.evidence.length, evidence.length);
    assert.equal(restored?.verification?.evidence, evidence);
    store.close();
  } finally {
    globalThis.indexedDB = originalIndexedDB;
  }
});

test("invalid verification evidence is rejected before a draft write", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const fake = createMemoryIndexedDb();
  globalThis.indexedDB = fake.indexedDB;

  try {
    const store = await openBrowserStore({ databaseName: "invalid-evidence-progress" });
    await assert.rejects(
      store.saveDraft({
        courseId: "sample",
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        source: "alpha",
        expectedRevision: 0,
        verification: {
          passed: true,
          source: "alpha",
          exerciseRevision: 1,
          checkRevision: 1,
          executionKey: "synthetic-v1",
          evidence: 1n,
        },
      }),
      /JSON values/,
    );
    assert.equal(fake.transactions.length, 0);
    assert.equal(await store.loadDraft("sample", "first"), null);
    store.close();
  } finally {
    globalThis.indexedDB = originalIndexedDB;
  }
});

test("loading rejects alternatives with invalid local verification bindings or JSON", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const fake = createMemoryIndexedDb();
  globalThis.indexedDB = fake.indexedDB;

  try {
    const store = await openBrowserStore({ databaseName: "invalid-alternative-progress" });
    const record = (verification) => ({
      formatVersion: 1,
      courseId: "sample",
      courseRevision: 1,
      blockId: "first",
      exerciseRevision: 1,
      source: "alpha",
      revision: 1,
      alternatives: [
        {
          source: "beta",
          courseRevision: 1,
          exerciseRevision: 1,
          expectedRevision: 0,
          verification,
        },
      ],
    });
    const evidence = {
      passed: true,
      source: "beta",
      exerciseRevision: 1,
      checkRevision: 1,
      executionKey: "synthetic-v1",
      evidence: "synthetic-pass",
    };
    fake.seedRecord("sample", "first", record({ ...evidence, source: "other" }));
    await assert.rejects(store.loadDraft("sample", "first"), /source binding/);

    fake.seedRecord("sample", "first", record({ ...evidence, evidence: 1n }));
    await assert.rejects(store.loadDraft("sample", "first"), /JSON values/);
    store.close();
  } finally {
    globalThis.indexedDB = originalIndexedDB;
  }
});

test("a synchronous IndexedDB write error rejects without persisting the draft", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const fake = createMemoryIndexedDb();
  globalThis.indexedDB = fake.indexedDB;

  try {
    const store = await openBrowserStore({ databaseName: "failed-write-progress" });
    const draft = {
      courseId: "sample",
      courseRevision: 1,
      blockId: "first",
      exerciseRevision: 1,
      source: "alpha",
      expectedRevision: 0,
    };
    const writeError = new DOMException("quota exceeded", "QuotaExceededError");
    fake.failNextPut(writeError);

    await assert.rejects(store.saveDraft(draft), (error) => error === writeError);
    assert.equal(await store.loadDraft("sample", "first"), null);
    assert.deepEqual(await store.saveDraft(draft), {
      status: "saved",
      revision: 1,
    });
    store.close();
  } finally {
    globalThis.indexedDB = originalIndexedDB;
  }
});

test("resolves a selected alternative with compare-and-swap and keeps the active draft", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const fake = createMemoryIndexedDb();
  globalThis.indexedDB = fake.indexedDB;

  try {
    const store = await openBrowserStore({ databaseName: "sample-progress" });
    const key = {
      courseId: "sample",
      courseRevision: 1,
      blockId: "first",
      exerciseRevision: 1,
    };
    await store.saveDraft({ ...key, source: "base", expectedRevision: 0 });
    await store.saveDraft({ ...key, source: "alpha", expectedRevision: 1 });
    await store.saveDraft({ ...key, source: "beta", expectedRevision: 1 });
    const before = await store.loadDraft("sample", "first");

    const stale = await store.resolveDraft({
      courseId: "sample",
      blockId: "first",
      expectedRevision: 1,
      alternativeIndex: 0,
    });
    const afterStale = await store.loadDraft("sample", "first");
    const outOfRange = await store.resolveDraft({
      courseId: "sample",
      blockId: "first",
      expectedRevision: 2,
      alternativeIndex: 1,
    });
    const afterOutOfRange = await store.loadDraft("sample", "first");
    const malformed = await store.resolveDraft({
      courseId: "sample",
      blockId: "first",
      expectedRevision: 2,
      alternativeIndex: -1,
    });
    const invalidInput = await store.resolveDraft(null);
    const resolved = await store.resolveDraft({
      courseId: "sample",
      blockId: "first",
      expectedRevision: 2,
      alternativeIndex: 0,
    });
    const afterResolution = await store.loadDraft("sample", "first");

    assert.deepEqual(before, {
      formatVersion: 1,
      ...key,
      source: "alpha",
      revision: 2,
      alternatives: [
        {
          source: "beta",
          courseRevision: 1,
          exerciseRevision: 1,
          expectedRevision: 1,
        },
      ],
    });
    assert.deepEqual(stale, { status: "conflict", currentRevision: 2 });
    assert.deepEqual(afterStale, before);
    assert.deepEqual(outOfRange, {
      status: "invalid",
      reason: "alternative-index-out-of-range",
    });
    assert.deepEqual(afterOutOfRange, before);
    assert.deepEqual(malformed, {
      status: "invalid",
      reason: "invalid-alternative-index",
    });
    assert.deepEqual(invalidInput, {
      status: "invalid",
      reason: "invalid-input",
    });
    assert.deepEqual(resolved, { status: "saved", revision: 3 });
    assert.equal(afterResolution?.source, "beta");
    assert.equal(afterResolution?.revision, 3);
    assert.deepEqual(afterResolution?.alternatives, [
      {
        source: "alpha",
        courseRevision: 1,
        exerciseRevision: 1,
        expectedRevision: 2,
      },
    ]);
    assert.equal(fake.transactions[4].mode, "readwrite");
    assert.deepEqual(fake.transactions[4].operations, ["get"]);
    assert.equal(fake.transactions[6].mode, "readwrite");
    assert.deepEqual(fake.transactions[6].operations, ["get"]);
    assert.equal(fake.transactions[8].mode, "readwrite");
    assert.deepEqual(fake.transactions[8].operations, ["get", "put"]);
    store.close();
  } finally {
    globalThis.indexedDB = originalIndexedDB;
  }
});
