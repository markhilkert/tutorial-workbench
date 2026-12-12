import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  createPagecraftCourse,
  PAGECRAFT_ENGINE_DIGEST,
} from "../src/modules/pagecraft/index.ts";

const seed = [{ id: 7, name: "Ada" }];

test("seed rows are validated against the engine ABI before loading", () => {
  const course = createPagecraftCourse();
  let loads = 0;
  const engine = {
    digest: PAGECRAFT_ENGINE_DIGEST,
    loadBytes() {
      loads += 1;
      return new Uint8Array();
    },
  };
  const invalidSeeds = [
    [{ id: 7, name: "Ada" }, { id: 7, name: "Lin" }],
    [{ id: -1, name: "Ada" }],
    [{ id: 0x1_0000_0000, name: "Ada" }],
    [{ id: 7, name: "é".repeat(61) }],
  ];

  try {
    for (const [index, invalidSeed] of invalidSeeds.entries()) {
      assert.throws(
        () => course.attach({
          sessionId: `invalid-${index}`,
          lifetime: "course",
          seed: invalidSeed,
          engine,
        }),
        /seed/i,
      );
    }
    assert.equal(loads, 0);
  } finally {
    course.dispose();
  }
});

test("an invalid active Worker result loses only its session until reset", async () => {
  const { engine } = await bundledEngine();
  const originalWorker = globalThis.Worker;
  const workers = [];
  globalThis.Worker = createWorkerStub(workers, (worker, message) => {
    if (message.type === "init") {
      worker.rows = message.seed.map((row) => ({ ...row }));
      queueMicrotask(() => worker.reply(message, "ready"));
      return;
    }
    const result = worker.index === 0
      ? { ok: true }
      : rowsForQuery(message.sql, worker.rows);
    queueMicrotask(() => worker.reply(message, "result", { result }));
  });
  const course = createPagecraftCourse();
  const lab = course.attach({ sessionId: "lab", lifetime: "course", seed, engine });
  const other = course.attach({ sessionId: "other", lifetime: "course", seed, engine });

  try {
    const failed = await lab.runtime.run({ source: "malformed result" });
    assert.equal(failed.kind, "runtime-error");
    assert.equal(workers[0].terminated, true);
    assert.equal(lab.getSnapshot().result, null);
    assert.match(lab.getSnapshot().notice, /reset is required/i);

    const independent = await other.runtime.run({ source: "independent remains usable" });
    assert.equal(independent.kind, "success");

    await lab.reset();
    const recovered = await lab.runtime.run({ source: "recovered" });
    assert.equal(recovered.kind, "success");
    assert.deepEqual(recovered.result.allRows, seed);
  } finally {
    lab.dispose();
    other.dispose();
    course.dispose();
    globalThis.Worker = originalWorker;
  }
});

test("out-of-domain Worker rows in either result list lose only the affected session", async () => {
  const { engine } = await bundledEngine();
  const originalWorker = globalThis.Worker;
  const invalidResults = [
    fakeResult("bad row", [{ id: -1, name: "Ada" }], seed),
    fakeResult("bad allRows", seed, [{ id: 0x1_0000_0000, name: "Ada" }]),
    fakeResult("bad UTF-8 name", [{ id: 7, name: "é".repeat(61) }], seed),
  ];

  try {
    for (const [index, invalidResult] of invalidResults.entries()) {
      const workers = [];
      globalThis.Worker = createWorkerStub(workers, (worker, message) => {
        if (message.type === "init") {
          worker.rows = message.seed.map((row) => ({ ...row }));
          queueMicrotask(() => worker.reply(message, "ready"));
          return;
        }
        const result =
          worker.index === 0
            ? invalidResult
            : rowsForQuery(message.sql, worker.rows);
        queueMicrotask(() => worker.reply(message, "result", { result }));
      });
      const course = createPagecraftCourse();
      const lab = course.attach({
        sessionId: `lab-${index}`,
        lifetime: "course",
        seed,
        engine,
      });
      const other = course.attach({
        sessionId: `other-${index}`,
        lifetime: "course",
        seed,
        engine,
      });

      try {
        const failed = await lab.runtime.run({ source: "SELECT * FROM users" });
        assert.notEqual(failed.kind, "success");
        assert.equal(workers[0].terminated, true);
        assert.match(lab.getSnapshot().notice, /reset is required/i);
        const independent = await other.runtime.run({
          source: "SELECT * FROM users",
        });
        assert.equal(independent.kind, "success");
      } finally {
        lab.dispose();
        other.dispose();
        course.dispose();
      }
    }
  } finally {
    globalThis.Worker = originalWorker;
  }
});

test("malformed present page data loses only its session", async () => {
  const { engine } = await bundledEngine();
  const originalWorker = globalThis.Worker;
  const corruptions = [
    (page) => {
      page.bytes[12] = 256;
    },
    (page) => {
      page.bytes[12] = -1;
    },
    (page) => {
      page.bytes.pop();
    },
    (page) => {
      page.lower = 7;
    },
    (page) => {
      page.lower = 12;
      page.slots = 1;
    },
  ];

  try {
    for (const [index, corrupt] of corruptions.entries()) {
      const page = emptyPage();
      corrupt(page);
      const workers = [];
      globalThis.Worker = createWorkerStub(workers, (worker, message) => {
        if (message.type === "init") {
          worker.rows = message.seed.map((row) => ({ ...row }));
          queueMicrotask(() => worker.reply(message, "ready"));
          return;
        }
        const result =
          worker.index === 0
            ? { ...fakeResult("bad page", seed), pages: [page] }
            : rowsForQuery(message.sql, worker.rows);
        queueMicrotask(() => worker.reply(message, "result", { result }));
      });
      const course = createPagecraftCourse();
      const lab = course.attach({
        sessionId: `bad-page-${index}`,
        lifetime: "course",
        seed,
        engine,
      });
      const other = course.attach({
        sessionId: `other-${index}`,
        lifetime: "course",
        seed,
        engine,
      });

      try {
        const failed = await lab.runtime.run({ source: "SELECT * FROM users" });
        assert.equal(failed.kind, "runtime-error");
        assert.equal(lab.getSnapshot().result, null);
        assert.equal(workers[0].terminated, true);
        assert.match(lab.getSnapshot().notice, /reset is required/i);
        assert.equal(
          (await other.runtime.run({ source: "SELECT * FROM users" })).kind,
          "success",
        );
      } finally {
        lab.dispose();
        other.dispose();
        course.dispose();
      }
    }
  } finally {
    globalThis.Worker = originalWorker;
  }
});

test("failed SQL retains valid page bytes independent of summary counters and row-only engines remain valid", async () => {
  const { engine } = await bundledEngine();
  const originalWorker = globalThis.Worker;
  globalThis.Worker = createWorkerStub([], (worker, message) => {
    if (message.type === "init") {
      queueMicrotask(() => worker.reply(message, "ready"));
      return;
    }
    const result =
      message.sql === "bad SQL"
        ? {
            ...fakeResult("unsupported statement", [], seed),
            ok: false,
            heapPages: 0,
            pages: [emptyPage()],
          }
        : fakeResult("row-only engine", seed);
    queueMicrotask(() => worker.reply(message, "result", { result }));
  });
  const course = createPagecraftCourse();
  const lab = course.attach({
    sessionId: "legacy-pages",
    lifetime: "course",
    seed,
    engine,
  });

  try {
    const failed = await lab.runtime.run({ source: "bad SQL" });
    assert.equal(failed.kind, "runtime-error");
    assert.equal(lab.getSnapshot().result.pages.length, 1);
    assert.equal(lab.getSnapshot().result.pages[0].bytes[0], 80);
    assert.equal(lab.getSnapshot().result.heapPages, 0);

    const legacy = await lab.runtime.run({ source: "SELECT * FROM users" });
    assert.equal(legacy.kind, "success");
    assert.equal(lab.getSnapshot().result.pages, undefined);
    assert.deepEqual(lab.getSnapshot().result.rows, seed);
  } finally {
    lab.dispose();
    course.dispose();
    globalThis.Worker = originalWorker;
  }
});

test("an out-of-domain candidate row cannot replace an active database", async () => {
  const { engine } = await bundledEngine();
  const originalWorker = globalThis.Worker;
  const workers = [];
  globalThis.Worker = createWorkerStub(workers, (worker, message) => {
    if (message.type === "init") {
      worker.rows = message.seed.map((row) => ({ ...row }));
      queueMicrotask(() => worker.reply(message, "ready"));
      return;
    }
    if (worker.index === 0 && message.sql.startsWith("INSERT INTO users")) {
      worker.rows.push({ id: 8, name: "Lin" });
    }
    const result =
      worker.index === 1
        ? fakeResult("candidate smoke", [{ id: -1, name: "invalid" }], seed)
        : rowsForQuery(message.sql, worker.rows);
    queueMicrotask(() => worker.reply(message, "result", { result }));
  });
  const course = createPagecraftCourse();
  const lab = course.attach({
    sessionId: "lab",
    lifetime: "course",
    seed,
    engine,
  });

  try {
    assert.equal(
      (await lab.runtime.run({ source: "INSERT INTO users VALUES (8, 'Lin')" }))
        .kind,
      "success",
    );
    await assert.rejects(lab.replaceEngine(engine), /invalid row/i);
    assert.equal(workers[0].terminated, false);
    assert.equal(workers[1].terminated, true);
    const active = await lab.runtime.run({
      source: "SELECT * FROM users WHERE id = 8",
    });
    assert.equal(active.kind, "success");
    assert.deepEqual(active.result.rows, [{ id: 8, name: "Lin" }]);
  } finally {
    lab.dispose();
    course.dispose();
    globalThis.Worker = originalWorker;
  }
});

test("course sessions share only identical seed, lifetime, and engine identity", () => {
  const course = createPagecraftCourse();
  const first = course.attach({ sessionId: "lab", lifetime: "course", seed });
  const second = course.attach({ sessionId: "lab", lifetime: "course", seed: [...seed] });

  assert.equal(first.getSnapshot().status, "idle");
  assert.equal(second.getSnapshot().status, "idle");
  assert.throws(
    () => course.attach({ sessionId: "lab", lifetime: "course", seed: [{ id: 8, name: "Lin" }] }),
    /different configuration/,
  );
  assert.throws(
    () => course.attach({ sessionId: "lab", lifetime: "block", seed }),
    /different configuration/,
  );

  let incompatibleEngineLoads = 0;
  assert.throws(
    () => course.attach({
      sessionId: "lab",
      lifetime: "course",
      seed,
      engine: {
        digest: "a".repeat(64),
        async loadBytes() {
          incompatibleEngineLoads += 1;
          return new Uint8Array();
        },
      },
    }),
    /different configuration/,
  );
  assert.equal(incompatibleEngineLoads, 0);

  first.dispose();
  assert.equal(second.getSnapshot().status, "idle");
  second.dispose();
  course.dispose();
});

test("disposed block's retained runtime cancellation leaves a shared session ready", async () => {
  const { engine } = await bundledEngine();
  const originalWorker = globalThis.Worker;
  const workers = [];
  globalThis.Worker = createWorkerStub(workers, (worker, message) => {
    if (message.type === "init") {
      worker.rows = message.seed.map((row) => ({ ...row }));
      queueMicrotask(() => worker.reply(message, "ready"));
      return;
    }
    if (message.sql.startsWith("INSERT")) {
      worker.rows.push({ id: 8, name: "Lin" });
    }
    queueMicrotask(() => worker.reply(message, "result", {
      result: rowsForQuery(message.sql, worker.rows),
    }));
  });
  const course = createPagecraftCourse();
  const departed = course.attach({ sessionId: "shared", lifetime: "course", seed, engine });
  const survivor = course.attach({ sessionId: "shared", lifetime: "course", seed, engine });
  const retainedCancel = departed.runtime.cancel;

  try {
    const inserted = await survivor.runtime.run({ source: "INSERT INTO users VALUES (8, 'Lin')" });
    assert.equal(inserted.kind, "success");
    departed.dispose();
    retainedCancel?.();
    assert.equal(workers[0].terminated, false);
    const query = await survivor.runtime.run({ source: "SELECT * FROM users WHERE id = 8" });
    assert.equal(query.kind, "success");
    assert.deepEqual(query.result.rows, [{ id: 8, name: "Lin" }]);
    assert.equal(workers.length, 1);
    survivor.runtime.cancel?.();
    assert.equal(workers[0].terminated, true);
    assert.match(survivor.getSnapshot().notice, /reset is required/i);
  } finally {
    departed.dispose();
    survivor.dispose();
    course.dispose();
    globalThis.Worker = originalWorker;
  }
});

test("a block-lifetime session ends on its final release", () => {
  const course = createPagecraftCourse();
  const first = course.attach({ sessionId: "scratch", lifetime: "block", seed });
  const second = course.attach({ sessionId: "scratch", lifetime: "block", seed });

  first.dispose();
  assert.equal(second.getSnapshot().status, "idle");
  second.dispose();
  assert.equal(second.getSnapshot().status, "disposed");

  const remounted = course.attach({ sessionId: "scratch", lifetime: "block", seed });
  assert.equal(remounted.getSnapshot().status, "idle");
  remounted.dispose();
  course.dispose();
});

test("reset cancels the old generation, clears subscribers, and leaves other sessions alive", async () => {
  const bytes = await readFile(new URL("../src/modules/pagecraft/pagecraft.wasm", import.meta.url));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), PAGECRAFT_ENGINE_DIGEST);
  const originalWorker = globalThis.Worker;
  const workers = [];
  let holdNextInitialization = false;

  class ControlledWorker {
    onmessage = null;
    onerror = null;
    requests = [];
    terminated = false;

    constructor() {
      workers.push(this);
    }

    postMessage(message) {
      this.requests.push(message);
      if (message.type === "init") {
        if (holdNextInitialization) {
          holdNextInitialization = false;
          this.pendingInitialization = message;
        } else {
          queueMicrotask(() => this.reply(message, "ready"));
        }
      }
      if (message.type === "run" && message.sql !== "stall") {
        queueMicrotask(() => this.reply(message, "result", { result: fakeResult(message.sql) }));
      }
    }

    reply(request, type, fields = {}) {
      this.onmessage?.({ data: { version: 1, id: request.id, type, ...fields } });
    }

    terminate() {
      this.terminated = true;
    }
  }

  globalThis.Worker = ControlledWorker;
  const course = createPagecraftCourse();
  const engine = {
    digest: PAGECRAFT_ENGINE_DIGEST,
    async loadBytes() {
      return new Uint8Array(bytes);
    },
  };
  const lab = course.attach({ sessionId: "lab", lifetime: "course", seed, engine });
  const peer = course.attach({ sessionId: "lab", lifetime: "course", seed, engine });
  const other = course.attach({ sessionId: "other", lifetime: "course", seed, engine });

  try {
    const otherBefore = await other.runtime.run({ source: "before reset" });
    assert.equal(otherBefore.kind, "success");
    const active = lab.runtime.run({ source: "stall" });
    await until(() => workers.some((worker) => worker.requests.some((request) => request.type === "run" && request.sql === "stall")));
    const queued = peer.runtime.run({ source: "queued before reset" });
    const oldLabWorker = workers.find((worker) => worker.requests.some((request) => request.type === "run" && request.sql === "stall"));
    const activeRequest = oldLabWorker.requests.find((request) => request.sql === "stall");

    holdNextInitialization = true;
    const supersededReset = peer.reset();
    const supersededSettlement = supersededReset.then(() => null, (error) => error);
    await until(() => workers.length === 3 && workers[2].pendingInitialization);
    const [activeResult, queuedResult] = await Promise.all([active, queued]);
    assert.equal(activeResult.kind, "cancelled");
    assert.equal(queuedResult.kind, "cancelled");
    assert.equal(oldLabWorker.terminated, true);

    const latestReset = lab.reset();
    await latestReset;
    const supersededError = await supersededSettlement;
    assert.match(supersededError.message, /cancelled because/);
    assert.equal(workers[2].terminated, true);
    assert.equal(workers[0].terminated, false);
    assert.equal(peer.getSnapshot().result, null);
    assert.match(peer.getSnapshot().notice, /discarded/);

    oldLabWorker.reply(activeRequest, "result", { result: fakeResult("stale after reset") });
    workers[2].reply(workers[2].pendingInitialization, "ready");
    assert.equal(peer.getSnapshot().result, null);
    assert.match(peer.getSnapshot().notice, /discarded/);
    assert.equal(workers[3].requests.some((request) => request.sql === "queued before reset"), false);

    const otherAfter = await other.runtime.run({ source: "other remains alive" });
    assert.equal(otherAfter.kind, "success");
    const fresh = await peer.runtime.run({ source: "fresh generation" });
    assert.equal(fresh.kind, "success");
    assert.equal(fresh.result.message, "fresh generation");
  } finally {
    lab.dispose();
    peer.dispose();
    other.dispose();
    course.dispose();
    globalThis.Worker = originalWorker;
  }
});

test("Stop loses one shared session, cancels queued work, and reset recovers it", async () => {
  const bytes = await readFile(
    new URL("../src/modules/pagecraft/pagecraft.wasm", import.meta.url),
  );
  const originalWorker = globalThis.Worker;
  const workers = [];

  class ControlledWorker {
    onmessage = null;
    onerror = null;
    requests = [];
    terminated = false;

    constructor() {
      workers.push(this);
    }

    postMessage(message) {
      this.requests.push(message);
      if (message.type === "init")
        queueMicrotask(() => this.reply(message, "ready"));
      if (message.type === "run" && message.sql !== "stall") {
        queueMicrotask(() =>
          message.sql === "fatal"
            ? this.reply(message, "error", {
                error: "Synthetic trap",
                fatal: true,
              })
            : this.reply(message, "result", {
                result: fakeResult(message.sql),
              }),
        );
      }
    }

    reply(request, type, fields = {}) {
      this.onmessage?.({
        data: { version: 1, id: request.id, type, ...fields },
      });
    }

    terminate() {
      this.terminated = true;
    }
  }

  globalThis.Worker = ControlledWorker;
  const course = createPagecraftCourse();
  const engine = {
    digest: PAGECRAFT_ENGINE_DIGEST,
    async loadBytes() {
      return new Uint8Array(bytes);
    },
  };
  const lab = course.attach({
    sessionId: "lab",
    lifetime: "course",
    seed,
    engine,
  });
  const peer = course.attach({
    sessionId: "lab",
    lifetime: "course",
    seed,
    engine,
  });
  const other = course.attach({
    sessionId: "other",
    lifetime: "course",
    seed,
    engine,
  });
  const notices = [];
  lab.subscribe((snapshot) => notices.push(snapshot.notice));
  peer.subscribe((snapshot) => notices.push(snapshot.notice));

  try {
    assert.equal(
      (await other.runtime.run({ source: "other survives Stop" })).kind,
      "success",
    );
    const active = lab.runtime.run({ source: "stall" });
    await until(() =>
      workers.some((worker) =>
        worker.requests.some((request) => request.sql === "stall"),
      ),
    );
    const queued = peer.runtime.run({ source: "queued" });
    const oldWorker = workers.find((worker) =>
      worker.requests.some((request) => request.sql === "stall"),
    );

    peer.stop();
    const [activeResult, queuedResult] = await Promise.all([active, queued]);
    assert.equal(activeResult.kind, "cancelled");
    assert.equal(queuedResult.kind, "cancelled");
    assert.equal(oldWorker.terminated, true);
    assert.equal(lab.getSnapshot().result, null);
    assert.equal(peer.getSnapshot().result, null);
    assert.match(lab.getSnapshot().notice, /lost/i);
    assert.match(peer.getSnapshot().notice, /reset is required/i);
    assert.equal(
      notices.some((notice) => /reset is required/i.test(notice ?? "")),
      true,
    );

    assert.equal(
      (await other.runtime.run({ source: "other still survives" })).kind,
      "success",
    );
    await lab.reset();
    assert.equal(
      (await peer.runtime.run({ source: "recovered" })).kind,
      "success",
    );

    const fatal = lab.runtime.run({ source: "fatal" });
    await until(() =>
      workers.some((worker) =>
        worker.requests.some((request) => request.sql === "fatal"),
      ),
    );
    const queuedAfterFatal = peer.runtime.run({ source: "queued after fatal" });
    const [fatalResult, queuedAfterFatalResult] = await Promise.all([
      fatal,
      queuedAfterFatal,
    ]);
    assert.equal(fatalResult.kind, "runtime-error");
    assert.equal(queuedAfterFatalResult.kind, "cancelled");
    assert.match(peer.getSnapshot().notice, /reset is required/i);
  } finally {
    lab.dispose();
    peer.dispose();
    other.dispose();
    course.dispose();
    globalThis.Worker = originalWorker;
  }
});

test("Stop, Reset, and disposal settle pre-Worker requests and fence late byte loads", async () => {
  const bytes = await readFile(
    new URL("../src/modules/pagecraft/pagecraft.wasm", import.meta.url),
  );
  const originalWorker = globalThis.Worker;
  const workers = [];
  let loadStarted = false;
  let finishLoad;

  class ControlledWorker {
    onmessage = null;
    onerror = null;

    constructor() {
      workers.push(this);
    }

    postMessage(message) {
      if (message.type === "init") {
        queueMicrotask(() =>
          this.onmessage?.({
            data: { version: 1, id: message.id, type: "ready" },
          }),
        );
      }
    }

    terminate() {}
  }

  globalThis.Worker = ControlledWorker;
  const course = createPagecraftCourse();
  const engine = {
    digest: PAGECRAFT_ENGINE_DIGEST,
    loadBytes() {
      loadStarted = true;
      return new Promise((resolve) => {
        finishLoad = resolve;
      });
    },
  };
  const stopped = course.attach({
    sessionId: "stop",
    lifetime: "course",
    seed,
    engine,
  });
  const reset = course.attach({
    sessionId: "reset",
    lifetime: "course",
    seed,
    engine,
  });
  const disposed = course.attach({
    sessionId: "dispose",
    lifetime: "block",
    seed,
    engine,
  });

  try {
    const stoppedRun = stopped.runtime.run({ source: "SELECT 1" });
    const resetRun = reset.runtime.run({ source: "SELECT 1" });
    const disposedRun = disposed.runtime.run({ source: "SELECT 1" });
    await until(() => loadStarted);

    stopped.stop();
    const resetting = reset.reset();
    disposed.dispose();
    const results = await Promise.all([stoppedRun, resetRun, disposedRun]);
    assert.deepEqual(
      results.map((result) => result.kind),
      ["cancelled", "cancelled", "cancelled"],
    );
    assert.equal(disposed.getSnapshot().status, "disposed");
    assert.equal(workers.length, 0);

    finishLoad(new Uint8Array(bytes));
    await resetting;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(workers.length, 1);
    assert.match(stopped.getSnapshot().notice, /reset is required/i);
    assert.equal(disposed.getSnapshot().status, "disposed");
  } finally {
    stopped.dispose();
    reset.dispose();
    disposed.dispose();
    course.dispose();
    globalThis.Worker = originalWorker;
  }
});

test("the five-second deadline covers engine byte acquisition", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let deadline;
  globalThis.setTimeout = (callback, milliseconds) => {
    assert.equal(milliseconds, 5000);
    deadline = callback;
    return 1;
  };
  globalThis.clearTimeout = () => {};

  const course = createPagecraftCourse();
  let loadStarted = false;
  const block = course.attach({
    sessionId: "loading",
    lifetime: "course",
    seed,
    engine: {
      digest: PAGECRAFT_ENGINE_DIGEST,
      loadBytes() {
        loadStarted = true;
        return new Promise(() => {});
      },
    },
  });

  try {
    const operation = block.runtime.run({ source: "SELECT 1" });
    while (!loadStarted) await Promise.resolve();
    assert.equal(typeof deadline, "function");
    deadline();
    assert.equal((await operation).kind, "timeout");
    assert.match(block.getSnapshot().notice, /reset is required/i);
  } finally {
    block.dispose();
    course.dispose();
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test("replacement cancels old active and queued work and ignores its late reply", async () => {
  const { engine } = await bundledEngine();
  const originalWorker = globalThis.Worker;
  const workers = [];
  const workerClass = createWorkerStub(workers, (worker, message) => {
    if (message.type === "init") {
      worker.rows = message.seed.map((row) => ({ ...row }));
      queueMicrotask(() => worker.reply(message, "ready"));
      return;
    }
    if (worker.index === 0 && message.sql === "stall") return;
    if (message.sql.startsWith("INSERT INTO users")) {
      worker.rows.push({ id: 8, name: "Lin" });
    }
    queueMicrotask(() =>
      worker.reply(message, "result", {
        result: rowsForQuery(message.sql, worker.rows),
      }),
    );
  });
  globalThis.Worker = workerClass;
  const course = createPagecraftCourse();
  const lab = course.attach({
    sessionId: "lab",
    lifetime: "course",
    seed,
    engine,
  });
  const peer = course.attach({
    sessionId: "lab",
    lifetime: "course",
    seed,
    engine,
  });

  try {
    await lab.runtime.run({ source: "INSERT INTO users VALUES (8, 'Lin')" });
    const active = lab.runtime.run({ source: "stall" });
    await until(() =>
      workers[0]?.requests.some((request) => request.sql === "stall"),
    );
    const queued = peer.runtime.run({
      source: "SELECT * FROM users WHERE id = 8",
    });
    const stalledRequest = workers[0].requests.find(
      (request) => request.sql === "stall",
    );

    await peer.replaceEngine(engine);
    const [activeResult, queuedResult] = await Promise.all([active, queued]);
    assert.equal(activeResult.kind, "cancelled");
    assert.equal(queuedResult.kind, "cancelled");
    assert.equal(workers[0].terminated, true);
    workers[0].reply(stalledRequest, "result", {
      result: fakeResult(
        "late Lin",
        [{ id: 8, name: "Lin" }],
        [
          { id: 7, name: "Ada" },
          { id: 8, name: "Lin" },
        ],
      ),
    });
    assert.equal(peer.getSnapshot().result, null);
    assert.match(peer.getSnapshot().notice, /discarded/i);

    const seeded = await peer.runtime.run({ source: "SELECT * FROM users" });
    assert.equal(seeded.kind, "success");
    assert.deepEqual(seeded.result.allRows, [{ id: 7, name: "Ada" }]);
  } finally {
    lab.dispose();
    peer.dispose();
    course.dispose();
    globalThis.Worker = originalWorker;
  }
});

test("candidate traps and invalid query output preserve the active engine", async () => {
  const { engine } = await bundledEngine();
  const originalWorker = globalThis.Worker;
  const workers = [];
  const workerClass = createWorkerStub(workers, (worker, message) => {
    if (worker.index === 1 && message.type === "init") {
      queueMicrotask(() =>
        worker.reply(message, "error", {
          error: "Synthetic candidate trap",
          fatal: true,
        }),
      );
      return;
    }
    if (message.type === "init") {
      worker.rows = message.seed.map((row) => ({ ...row }));
      queueMicrotask(() => worker.reply(message, "ready"));
      return;
    }
    if (worker.index === 2) {
      queueMicrotask(() =>
        worker.reply(message, "error", {
          error: "Invalid JSON from candidate",
          fatal: true,
        }),
      );
      return;
    }
    if (worker.index === 3) {
      queueMicrotask(() =>
        worker.reply(message, "result", {
          result: { ok: true, rows: "invalid" },
        }),
      );
      return;
    }
    if (message.sql.startsWith("INSERT INTO users")) {
      worker.rows.push({ id: 8, name: "Lin" });
    }
    queueMicrotask(() =>
      worker.reply(message, "result", {
        result: rowsForQuery(message.sql, worker.rows),
      }),
    );
  });
  globalThis.Worker = workerClass;
  const course = createPagecraftCourse();
  const lab = course.attach({
    sessionId: "lab",
    lifetime: "course",
    seed,
    engine,
  });

  try {
    await lab.runtime.run({ source: "INSERT INTO users VALUES (8, 'Lin')" });
    for (let index = 1; index <= 3; index += 1) {
      const expectedFailure = [
        /Synthetic candidate trap/,
        /Invalid JSON from candidate/,
        /invalid rows/i,
      ][index - 1];
      await assert.rejects(lab.replaceEngine(engine), expectedFailure);
      assert.equal(workers[0].terminated, false);
      const active = await lab.runtime.run({
        source: "SELECT * FROM users WHERE id = 8",
      });
      assert.equal(active.kind, "success");
      assert.deepEqual(active.result.rows, [{ id: 8, name: "Lin" }]);
    }
  } finally {
    lab.dispose();
    course.dispose();
    globalThis.Worker = originalWorker;
  }
});

test("Reset supersedes a candidate and fences its late Worker reply", async () => {
  const { engine } = await bundledEngine();
  const originalWorker = globalThis.Worker;
  const workers = [];
  const workerClass = createWorkerStub(workers, (worker, message) => {
    if (worker.index === 1 && message.type === "init") {
      worker.heldInitialization = message;
      return;
    }
    if (message.type === "init") {
      worker.rows = message.seed.map((row) => ({ ...row }));
      queueMicrotask(() => worker.reply(message, "ready"));
      return;
    }
    if (message.sql.startsWith("INSERT INTO users")) {
      worker.rows.push({ id: 8, name: "Lin" });
    }
    queueMicrotask(() =>
      worker.reply(message, "result", {
        result: rowsForQuery(message.sql, worker.rows),
      }),
    );
  });
  globalThis.Worker = workerClass;
  const course = createPagecraftCourse();
  const lab = course.attach({
    sessionId: "lab",
    lifetime: "course",
    seed,
    engine,
  });
  const peer = course.attach({
    sessionId: "lab",
    lifetime: "course",
    seed,
    engine,
  });

  try {
    await lab.runtime.run({ source: "INSERT INTO users VALUES (8, 'Lin')" });
    const replacing = peer.replaceEngine(engine);
    await until(() => workers[1]?.heldInitialization);
    const reset = lab.reset();
    await assert.rejects(replacing, /cancelled/i);
    await reset;
    assert.equal(workers[1].terminated, true);
    workers[1].reply(workers[1].heldInitialization, "ready");
    const seeded = await peer.runtime.run({ source: "SELECT * FROM users" });
    assert.equal(seeded.kind, "success");
    assert.deepEqual(seeded.result.allRows, [{ id: 7, name: "Ada" }]);
    assert.equal(peer.getSnapshot().result.allRows.length, 1);
  } finally {
    lab.dispose();
    peer.dispose();
    course.dispose();
    globalThis.Worker = originalWorker;
  }
});

test("a stalled candidate byte loader is bounded without touching the active engine", async () => {
  const { bytes, engine } = await bundledEngine();
  const originalWorker = globalThis.Worker;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const workers = [];
  let deadline;
  const workerClass = createWorkerStub(workers, (worker, message) => {
    if (message.type === "init") {
      worker.rows = message.seed.map((row) => ({ ...row }));
      queueMicrotask(() => worker.reply(message, "ready"));
      return;
    }
    if (message.sql.startsWith("INSERT INTO users")) {
      worker.rows.push({ id: 8, name: "Lin" });
    }
    queueMicrotask(() =>
      worker.reply(message, "result", {
        result: rowsForQuery(message.sql, worker.rows),
      }),
    );
  });
  globalThis.Worker = workerClass;
  globalThis.setTimeout = (callback, milliseconds) => {
    assert.equal(milliseconds, 5000);
    deadline = callback;
    return 1;
  };
  globalThis.clearTimeout = () => {};
  const course = createPagecraftCourse();
  const lab = course.attach({
    sessionId: "lab",
    lifetime: "course",
    seed,
    engine,
  });
  let loadStarted = false;
  let finishLoad;
  const variantBytes = new Uint8Array(bytes.length + 7);
  const customSection = new Uint8Array([0, 5, 4, 116, 101, 115, 116]);
  variantBytes.set(bytes);
  variantBytes.set(customSection, bytes.length);
  const variantDigest = createHash("sha256").update(variantBytes).digest("hex");

  try {
    await lab.runtime.run({ source: "INSERT INTO users VALUES (8, 'Lin')" });
    const replacing = lab.replaceEngine({
      digest: variantDigest,
      loadBytes() {
        loadStarted = true;
        return new Promise((resolve) => {
          finishLoad = resolve;
        });
      },
    });
    while (!loadStarted) await Promise.resolve();
    deadline();
    await assert.rejects(replacing, /deadline/i);
    finishLoad(variantBytes);
    await new Promise((resolve) => originalSetTimeout(resolve, 30));
    assert.equal(workers.length, 1);
    assert.equal(workers[0].terminated, false);
    const active = await lab.runtime.run({
      source: "SELECT * FROM users WHERE id = 8",
    });
    assert.deepEqual(active.result.rows, [{ id: 8, name: "Lin" }]);

    let retryLoadStarted = false;
    const retry = lab.replaceEngine({
      digest: variantDigest,
      loadBytes() {
        retryLoadStarted = true;
        return Promise.resolve(variantBytes);
      },
    });
    await new Promise((resolve) => originalSetTimeout(resolve, 10));
    assert.equal(retryLoadStarted, true);
    await retry;
    assert.equal(workers.length, 2);
  } finally {
    lab.dispose();
    course.dispose();
    globalThis.Worker = originalWorker;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test("independent registrations of one callback survive a sibling unsubscribe", () => {
  const course = createPagecraftCourse();
  const first = course.attach({ sessionId: "lab", lifetime: "course", seed });
  const second = course.attach({ sessionId: "lab", lifetime: "course", seed });
  const notices = [];
  const callback = (snapshot) => {
    if (snapshot.notice) notices.push(snapshot.notice);
  };

  try {
    const unsubscribeFirst = first.subscribe(callback);
    second.subscribe(callback);
    unsubscribeFirst();
    second.stop();
    assert.equal(notices.length, 1);
    assert.match(notices[0], /reset is required/i);
  } finally {
    first.dispose();
    second.dispose();
    course.dispose();
  }
});

test("repeated same-block registrations of one callback unsubscribe independently", () => {
  const course = createPagecraftCourse();
  const block = course.attach({ sessionId: "lab", lifetime: "course", seed });
  const notices = [];
  const callback = (snapshot) => {
    if (snapshot.notice) notices.push(snapshot.notice);
  };

  try {
    const unsubscribeFirst = block.subscribe(callback);
    block.subscribe(callback);
    unsubscribeFirst();
    block.stop();
    assert.equal(notices.length, 1);
  } finally {
    block.dispose();
    course.dispose();
  }
});

test("reentrant disposal prevents delivery to a removed Pagecraft registration", () => {
  const course = createPagecraftCourse();
  const first = course.attach({ sessionId: "lab", lifetime: "course", seed });
  const second = course.attach({ sessionId: "lab", lifetime: "course", seed });
  let disposedNotifications = 0;
  let armed = false;
  first.subscribe((snapshot) => {
    if (armed && snapshot.status === "error") second.dispose();
  });
  second.subscribe((snapshot) => {
    if (armed && snapshot.status === "error") disposedNotifications += 1;
  });
  armed = true;

  try {
    first.stop();
    assert.equal(disposedNotifications, 0);
  } finally {
    first.dispose();
    second.dispose();
    course.dispose();
  }
});

test("an initial subscriber exception leaves no unreachable registration", () => {
  const course = createPagecraftCourse();
  const block = course.attach({ sessionId: "lab", lifetime: "course", seed });
  let calls = 0;
  const throwing = () => {
    calls += 1;
    throw new Error("Synthetic initial subscriber failure.");
  };

  try {
    assert.throws(
      () => block.subscribe(throwing),
      /Synthetic initial subscriber failure/,
    );
    block.stop();
    assert.equal(calls, 1);
  } finally {
    block.dispose();
    course.dispose();
  }
});

async function bundledEngine() {
  const bytes = await readFile(
    new URL("../src/modules/pagecraft/pagecraft.wasm", import.meta.url),
  );
  return {
    bytes,
    engine: {
      digest: PAGECRAFT_ENGINE_DIGEST,
      async loadBytes() {
        return new Uint8Array(bytes);
      },
    },
  };
}

function createWorkerStub(workers, onPostMessage) {
  return class ControlledWorker {
    onmessage = null;
    onerror = null;
    requests = [];
    terminated = false;
    rows = [];

    constructor() {
      this.index = workers.length;
      workers.push(this);
    }

    postMessage(message) {
      this.requests.push(message);
      onPostMessage(this, message);
    }

    reply(request, type, fields = {}) {
      this.onmessage?.({
        data: { version: 1, id: request.id, type, ...fields },
      });
    }

    terminate() {
      this.terminated = true;
    }
  };
}

function rowsForQuery(sql, allRows) {
  const id = /\bWHERE\s+id\s*=\s*(-?\d+)/i.exec(sql)?.[1];
  const rows =
    id === undefined
      ? [...allRows]
      : allRows.filter((row) => row.id === Number(id));
  return fakeResult(sql, rows, allRows);
}

function fakeResult(message, rows = [], allRows = rows) {
  return {
    ok: true,
    message,
    rows,
    allRows,
    heapPages: 0,
    indexNodes: 0,
    rowsChecked: 0,
    inTransaction: false,
    indexed: false,
    walBytes: 0,
  };
}

function emptyPage() {
  const bytes = Array(256).fill(0);
  bytes.splice(0, 8, 80, 71, 67, 49, 8, 0, 0, 1);
  return { lower: 8, upper: 256, slots: 0, bytes };
}

async function until(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("condition did not become true");
}
