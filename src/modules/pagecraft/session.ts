import type { RuntimeResult, WorkbenchRuntime } from "../../workbench/types";

export const PAGECRAFT_ENGINE_DIGEST =
  "d608c4f8c1f9c757fa124f3c8d0efe4ee5df9304a744b617c6585cd3523c1a16";

const MAX_SQL_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_OPERATION_TIMEOUT_MS = 5000;
const MAX_ROW_ID = 0xffff_ffff;
const MAX_ROW_NAME_BYTES = 120;
const WORKER_SOURCE = String.raw`
const VERSION = 1;
const MAX_SQL_BYTES = ${MAX_SQL_BYTES};
const MAX_OUTPUT_BYTES = ${MAX_OUTPUT_BYTES};
const required = new Map([
  ["memory", "memory"], ["input_clear", "function"], ["input_push", "function"],
  ["run_sql", "function"], ["reset_db", "function"], ["output_len", "function"],
  ["output_byte", "function"],
]);
let engine;
let queue = Promise.resolve();

function reply(id, type, fields = {}) {
  self.postMessage({ version: VERSION, id, type, ...fields });
}

function execute(sql) {
  const input = new TextEncoder().encode(sql);
  if (input.byteLength > MAX_SQL_BYTES) throw new Error("SQL input exceeds 64 KiB.");
  try {
    engine.input_clear();
    for (const byte of input) engine.input_push(byte);
    engine.run_sql();
    const length = engine.output_len();
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_OUTPUT_BYTES) {
      const error = new Error("Pagecraft output exceeds 1 MiB.");
      error.fatal = true;
      throw error;
    }
    const bytes = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) bytes[index] = engine.output_byte(index) & 255;
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    error.fatal = true;
    throw error;
  }
}

function sqlString(value) {
  return "'" + value.replaceAll("'", "''") + "'";
}

async function initialize(message) {
  const module = await WebAssembly.compile(message.bytes);
  const exports = new Map(WebAssembly.Module.exports(module).map((entry) => [entry.name, entry.kind]));
  for (const [name, kind] of required) {
    if (exports.get(name) !== kind) throw new Error("Pagecraft module is missing required export: " + name);
  }
  if (WebAssembly.Module.imports(module).length !== 0) {
    throw new Error("Pagecraft module requires unsupported imports.");
  }
  const instance = await WebAssembly.instantiate(module, {});
  engine = instance.exports;
  engine.reset_db();
  for (const row of message.seed) {
    const seeded = execute("INSERT INTO users VALUES (" + row.id + ", " + sqlString(row.name) + ")");
    if (seeded.ok !== true) throw new Error("Could not seed Pagecraft session: " + seeded.message);
  }
}

async function handle(message) {
  if (!message || message.version !== VERSION || !Number.isSafeInteger(message.id)) {
    throw new Error("Invalid Pagecraft Worker request.");
  }
  if (message.type === "init") {
    await initialize(message);
    reply(message.id, "ready");
    return;
  }
  if (!engine) throw new Error("Pagecraft Worker is not initialized.");
  if (message.type === "run" && typeof message.sql === "string") {
    reply(message.id, "result", { result: execute(message.sql) });
    return;
  }
  throw new Error("Unsupported Pagecraft Worker request.");
}

self.onmessage = (event) => {
  const message = event.data;
  queue = queue.then(() => handle(message)).catch((error) => {
    reply(message && message.id, "error", {
      error: error instanceof Error ? error.message : String(error),
      fatal: (message && message.type === "init") || Boolean(error && error.fatal),
    });
  });
};
`;

export interface PagecraftRow {
  id: number;
  name: string;
}

export interface PagecraftQueryResult {
  ok: boolean;
  message: string;
  rows: readonly PagecraftRow[];
  allRows: readonly PagecraftRow[];
  heapPages: number;
  pages?: readonly PagecraftPage[];
  indexNodes: number;
  rowsChecked: number;
  inTransaction: boolean;
  indexed: boolean;
  walBytes: number;
}

export interface PagecraftPage {
  lower: number;
  upper: number;
  slots: number;
  bytes: readonly number[];
}

export interface PagecraftSessionSnapshot {
  status: "idle" | "starting" | "running" | "resetting" | "ready" | "error" | "disposed";
  result: PagecraftQueryResult | null;
  error: string | null;
  notice: string | null;
}

export interface PagecraftEngineSource {
  digest: string;
  loadBytes(): Promise<ArrayBuffer | Uint8Array>;
}

export interface PagecraftCourseOptions {
  engineUrl?: string | URL;
}

export interface PagecraftAttachOptions {
  sessionId: string;
  lifetime: "course" | "block";
  seed: readonly PagecraftRow[];
  engine?: PagecraftEngineSource;
}

export interface PagecraftBlock {
  readonly sessionId: string;
  readonly runtime: WorkbenchRuntime;
  getSnapshot(): PagecraftSessionSnapshot;
  subscribe(listener: (snapshot: PagecraftSessionSnapshot) => void): () => void;
  reset(): Promise<void>;
  stop(): void;
  replaceEngine(engine: PagecraftEngineSource): Promise<void>;
  dispose(): void;
}

export interface PagecraftCourse {
  attach(options: PagecraftAttachOptions): PagecraftBlock;
  dispose(): void;
}

interface SubscriberRegistration {
  listener: (snapshot: PagecraftSessionSnapshot) => void;
}

interface PendingRequest {
  expectedType: "ready" | "result";
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface CandidateAttempt {
  engine: PagecraftEngineSource;
  bytesLoaded: boolean;
  cancelled: boolean;
  cancellation: Promise<never>;
  cancel(error: Error): void;
  nextRequestId: number;
  pending: Map<number, PendingRequest>;
  worker?: Worker;
  workerUrl?: string;
}

interface Session {
  id: string;
  lifetime: "course" | "block";
  seed: readonly PagecraftRow[];
  seedIdentity: string;
  engine: PagecraftEngineSource;
  snapshot: PagecraftSessionSnapshot;
  subscribers: Set<SubscriberRegistration>;
  references: number;
  queue: Promise<void>;
  nextRequestId: number;
  pending: Map<number, PendingRequest>;
  operationWaiters: Map<number, Set<(error: Error) => void>>;
  candidate?: CandidateAttempt;
  worker?: Worker;
  workerGeneration?: number;
  workerUrl?: string;
  starting?: Promise<Worker>;
  startingGeneration?: number;
  disposed: boolean;
  lost: boolean;
  generation: number;
}

export function createPagecraftCourse(
  options: PagecraftCourseOptions = {},
): PagecraftCourse {
  const engineUrl = options.engineUrl ?? "/pagecraft.wasm";
  const defaultEngine: PagecraftEngineSource = {
    digest: PAGECRAFT_ENGINE_DIGEST,
    async loadBytes() {
      const response = await fetch(engineUrl);
      if (!response.ok) {
        throw new Error(`Pagecraft engine request failed with HTTP ${response.status}.`);
      }
      return new Uint8Array(await response.arrayBuffer());
    },
  };
  const sessions = new Map<string, Session>();
  const engineBytes = new Map<string, Promise<Uint8Array>>();
  let disposed = false;

  function loadEngine(source: PagecraftEngineSource): Promise<Uint8Array> {
    const existing = engineBytes.get(source.digest);
    if (existing) return existing;
    const loading = source.loadBytes().then(async (loaded) => {
      const bytes = loaded instanceof Uint8Array ? loaded.slice() : new Uint8Array(loaded.slice(0));
      const actualDigest = await digestBytes(bytes);
      if (actualDigest !== source.digest) {
        throw new Error("Pagecraft engine bytes do not match their declared SHA-256 digest.");
      }
      return bytes;
    });
    engineBytes.set(source.digest, loading);
    void loading.catch(() => engineBytes.delete(source.digest));
    return loading;
  }

  function attach(attachOptions: PagecraftAttachOptions): PagecraftBlock {
    if (disposed) throw new Error("Pagecraft course has been disposed.");
    const { sessionId, lifetime } = attachOptions;
    if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
      throw new Error("Pagecraft sessionId must be a non-empty string.");
    }
    if (lifetime !== "course" && lifetime !== "block") {
      throw new Error("Pagecraft lifetime must be 'course' or 'block'.");
    }
    const seed = validatePagecraftSeed(attachOptions.seed);
    const seedIdentity = JSON.stringify(seed);
    const engine = attachOptions.engine ?? defaultEngine;
    if (!/^[a-f0-9]{64}$/.test(engine.digest)) {
      throw new Error("Pagecraft engine identity must be a lowercase SHA-256 digest.");
    }

    let session = sessions.get(sessionId);
    if (session) {
      if (
        session.lifetime !== lifetime ||
        session.seedIdentity !== seedIdentity ||
        session.engine.digest !== engine.digest
      ) {
        throw new Error(`Pagecraft session '${sessionId}' is already active with different configuration.`);
      }
    } else {
      session = {
        id: sessionId,
        lifetime,
        seed,
        seedIdentity,
        engine,
        snapshot: { status: "idle", result: null, error: null, notice: null },
        subscribers: new Set(),
        references: 0,
        queue: Promise.resolve(),
        nextRequestId: 1,
        pending: new Map(),
        operationWaiters: new Map(),
        disposed: false,
        lost: false,
        generation: 0,
      };
      sessions.set(sessionId, session);
    }
    session.references += 1;
    return createBlock(session);
  }

  function createBlock(session: Session): PagecraftBlock {
    const subscriptions = new Set<SubscriberRegistration>();
    let blockDisposed = false;

    const runtime: WorkbenchRuntime = {
      languageId: "sql",
      cancel: () => {
        if (!blockDisposed) stopSession(session);
      },
      run: ({ source }) => {
        if (blockDisposed) {
          return Promise.resolve({ kind: "cancelled", details: "Pagecraft block has been disposed." });
        }
        return enqueueQuery(session, source).then(
          (result) => ({
            kind: result.ok ? "success" : "runtime-error",
            stdout: result.message,
            result,
          }) satisfies RuntimeResult & { result: PagecraftQueryResult },
          (error: unknown) => runtimeFailure(error),
        );
      },
    };

    return {
      sessionId: session.id,
      runtime,
      getSnapshot: () => session.snapshot,
      reset() {
        if (blockDisposed) {
          return Promise.reject(new Error("Pagecraft block has been disposed."));
        }
        return resetSession(session);
      },
      stop() {
        if (blockDisposed) return;
        stopSession(session);
      },
      replaceEngine(engine) {
        if (blockDisposed) {
          return Promise.reject(new Error("Pagecraft block has been disposed."));
        }
        return replaceEngine(session, engine);
      },
      subscribe(listener) {
        if (blockDisposed) throw new Error("Pagecraft block has been disposed.");
        const registration = { listener };
        subscriptions.add(registration);
        session.subscribers.add(registration);
        try {
          listener(session.snapshot);
        } catch (error) {
          subscriptions.delete(registration);
          session.subscribers.delete(registration);
          throw error;
        }
        return () => {
          subscriptions.delete(registration);
          session.subscribers.delete(registration);
        };
      },
      dispose() {
        if (blockDisposed) return;
        blockDisposed = true;
        for (const registration of subscriptions) {
          session.subscribers.delete(registration);
        }
        subscriptions.clear();
        session.references -= 1;
        if (session.lifetime === "block" && session.references === 0) {
          disposeSession(session, "disposed");
          sessions.delete(session.id);
        }
      },
    };
  }

  function notify(session: Session, snapshot: PagecraftSessionSnapshot): void {
    session.snapshot = snapshot;
    for (const registration of [...session.subscribers]) {
      if (!session.subscribers.has(registration)) continue;
      try {
        registration.listener(snapshot);
      } catch (error) {
        console.error("Pagecraft subscriber failed.", error);
      }
      if (session.snapshot !== snapshot) break;
    }
  }

  function sendRequest(
    session: Session,
    generation: number,
    type: "init" | "run",
    fields: Record<string, unknown>,
    transfer: Transferable[] = [],
  ): Promise<unknown> {
    assertGeneration(session, generation);
    const worker = session.worker;
    if (!worker || session.workerGeneration !== generation || session.disposed) {
      return Promise.reject(new Error("Pagecraft session is unavailable."));
    }
    const id = session.nextRequestId++;
    const expectedType = type === "init" ? "ready" : "result";
    return new Promise((resolve, reject) => {
      session.pending.set(id, { expectedType, resolve, reject });
      try {
        worker.postMessage({ version: 1, id, type, ...fields }, transfer);
      } catch (error) {
        session.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async function ensureWorker(
    session: Session,
    generation: number,
    allowLost = false,
  ): Promise<Worker> {
    if (session.disposed) throw new Error("Pagecraft session has been disposed.");
    assertGeneration(session, generation);
    if (session.lost && !allowLost) {
      throw new Error(session.snapshot.error ?? "Pagecraft session was lost; reset is required.");
    }
    if (session.worker && session.workerGeneration === generation) return session.worker;
    if (session.starting && session.startingGeneration === generation) return session.starting;
    if (!allowLost) {
      notify(session, {
        status: "starting",
        result: session.snapshot.result,
        error: null,
        notice: null,
      });
    }
    const starting = (async () => {
      const bytes = await loadEngine(session.engine);
      if (session.disposed) throw new Error("Pagecraft session has been disposed.");
      assertGeneration(session, generation);
      const workerUrl = URL.createObjectURL(
        new Blob([WORKER_SOURCE], { type: "text/javascript" }),
      );
      const worker = new Worker(workerUrl);
      session.worker = worker;
      session.workerGeneration = generation;
      session.workerUrl = workerUrl;
      bindActiveWorker(session, generation, worker);
      const buffer = bytes.slice().buffer;
      await sendRequest(session, generation, "init", { bytes: buffer, seed: session.seed }, [buffer]);
      assertGeneration(session, generation);
      return worker;
    })();
    session.starting = starting;
    session.startingGeneration = generation;
    try {
      return await starting;
    } catch (error) {
      if (generation === session.generation) {
        failSession(
          session,
          error instanceof Error ? error : new Error(String(error)),
          generation,
        );
      }
      throw error;
    } finally {
      if (session.starting === starting) {
        session.starting = undefined;
        session.startingGeneration = undefined;
      }
    }
  }

  function bindActiveWorker(
    session: Session,
    generation: number,
    worker: Worker,
  ): void {
    worker.onmessage = (event: MessageEvent<unknown>) => {
      if (session.generation !== generation || session.worker !== worker)
        return;
      const response = event.data;
      if (
        !isRecord(response) ||
        response.version !== 1 ||
        !Number.isSafeInteger(response.id)
      ) {
        failSession(
          session,
          new Error("Pagecraft Worker returned an invalid protocol message."),
          generation,
        );
        return;
      }
      const pending = session.pending.get(response.id as number);
      if (
        !pending ||
        (response.type !== pending.expectedType && response.type !== "error")
      ) {
        failSession(
          session,
          new Error("Pagecraft Worker returned an unexpected response."),
          generation,
        );
        return;
      }
      session.pending.delete(response.id as number);
      if (response.type === "error") {
        const error = new Error(
          typeof response.error === "string"
            ? response.error
            : "Pagecraft Worker failed.",
        );
        if (response.fatal === true) failSession(session, error, generation);
        pending.reject(error);
      } else {
        pending.resolve(response);
      }
    };
    worker.onerror = (event) => {
      if (session.generation !== generation || session.worker !== worker)
        return;
      event.preventDefault();
      failSession(
        session,
        new Error(event.message || "Pagecraft Worker failed."),
        generation,
      );
    };
  }

  function enqueueQuery(session: Session, sql: string): Promise<PagecraftQueryResult> {
    const generation = session.generation;
    const operation = session.queue.then(async () => {
      const result = await withDeadline(session, generation, async () => {
        if (session.disposed) throw new Error("Pagecraft session has been disposed.");
        assertGeneration(session, generation);
        if (session.lost) {
          throw new PagecraftStateChangedError(
            "Pagecraft session was lost; reset is required before running SQL again.",
          );
        }
        notify(session, {
          status: "running",
          result: session.snapshot.result,
          error: null,
          notice: null,
        });
        await ensureWorker(session, generation);
        assertGeneration(session, generation);
        const reply = await sendRequest(session, generation, "run", { sql });
        assertGeneration(session, generation);
        try {
          if (!isRecord(reply) || !isRecord(reply.result)) {
            throw new Error("Pagecraft Worker returned an invalid query result.");
          }
          return normalizeQueryResult(reply.result);
        } catch (error) {
          const invalidResult = error instanceof Error
            ? error
            : new Error(String(error));
          failSession(session, invalidResult, generation);
          throw invalidResult;
        }
      });
      notify(session, { status: "ready", result, error: null, notice: null });
      return result;
    });
    session.queue = operation.then(() => undefined, () => undefined);
    return operation.catch((error: unknown) => {
      if (error instanceof PagecraftTimeoutError) throw error;
      if (generation !== session.generation) {
        throw new PagecraftStateChangedError(
          "Pagecraft query was cancelled because the session was reset.",
        );
      }
      const message = errorMessage(error);
      if (!session.disposed && session.snapshot.status !== "error") {
        notify(session, {
          status: "error",
          result: session.snapshot.result,
          error: message,
          notice: null,
        });
      }
      throw error;
    });
  }

  function resetSession(session: Session): Promise<void> {
    if (session.disposed) {
      return Promise.reject(new Error("Pagecraft session has been disposed."));
    }
    cancelCandidate(
      session,
      new PagecraftStateChangedError(
        "Pagecraft replacement was cancelled because the session reset.",
      ),
    );
    const previousGeneration = session.generation;
    const generation = ++session.generation;
    session.lost = true;
    session.starting = undefined;
    session.startingGeneration = undefined;
    const cancelled = new PagecraftStateChangedError(
      "Pagecraft operation was cancelled because the session reset.",
    );
    rejectGenerationWaiters(session, previousGeneration, cancelled);
    rejectPending(session, cancelled);
    disposeWorker(session);
    notify(session, {
      status: "resetting",
      result: null,
      error: null,
      notice: "Resetting the database to its lesson seed; current SQL changes will be discarded.",
    });

    const resetting = (async () => {
      try {
        await withDeadline(session, generation, () => ensureWorker(session, generation, true));
        assertGeneration(session, generation);
        session.lost = false;
        notify(session, {
          status: "ready",
          result: null,
          error: null,
          notice: "Database reset to the lesson seed. Unsaved SQL changes were discarded.",
        });
      } catch (error) {
        if (generation === session.generation && !session.disposed) {
          session.lost = true;
          notify(session, {
            status: "error",
            result: null,
            error: errorMessage(error),
            notice: "Reset failed; the database state is unavailable. Try Reset again.",
          });
        }
        throw error;
      }
    })();
    session.queue = resetting.then(() => undefined, () => undefined);
    return resetting;
  }

  function replaceEngine(
    session: Session,
    engine: PagecraftEngineSource,
  ): Promise<void> {
    if (
      !engine ||
      typeof engine.loadBytes !== "function" ||
      !/^[a-f0-9]{64}$/.test(engine.digest)
    ) {
      return Promise.reject(
        new Error(
          "Pagecraft replacement requires a valid engine source and SHA-256 digest.",
        ),
      );
    }
    if (session.disposed) {
      return Promise.reject(new Error("Pagecraft session has been disposed."));
    }
    cancelCandidate(
      session,
      new PagecraftStateChangedError(
        "Pagecraft replacement was superseded by a newer replacement.",
      ),
    );
    const candidate = createCandidateAttempt(engine);
    session.candidate = candidate;
    let rejectTimeout!: (error: PagecraftTimeoutError) => void;
    const timeout = new Promise<never>((_resolve, reject) => {
      rejectTimeout = reject;
    });
    const startedAt = globalThis.performance?.now() ?? Date.now();
    const timer = setTimeout(() => {
      const error = candidateTimeoutError();
      forgetCandidateBytes(candidate);
      candidate.cancel(error);
      rejectTimeout(error);
    }, DEFAULT_OPERATION_TIMEOUT_MS);
    const validation = Promise.resolve().then(() =>
      validateCandidate(session, candidate),
    );
    return Promise.race([validation, timeout, candidate.cancellation])
      .then(() => {
        const currentTime = globalThis.performance?.now() ?? Date.now();
        if (currentTime - startedAt >= DEFAULT_OPERATION_TIMEOUT_MS) {
          const error = candidateTimeoutError();
          candidate.cancel(error);
          throw error;
        }
        assertCandidate(session, candidate);
        installCandidate(session, candidate);
      })
      .catch((error: unknown) => {
        if (session.candidate === candidate) session.candidate = undefined;
        forgetCandidateBytes(candidate);
        candidate.cancel(
          error instanceof Error ? error : new Error(String(error)),
        );
        throw error;
      })
      .finally(() => clearTimeout(timer));
  }

  function candidateTimeoutError(): PagecraftTimeoutError {
    return new PagecraftTimeoutError(
      `Pagecraft candidate validation exceeded the ${DEFAULT_OPERATION_TIMEOUT_MS / 1000}-second deadline.`,
    );
  }

  function createCandidateAttempt(
    engine: PagecraftEngineSource,
  ): CandidateAttempt {
    let rejectCancellation!: (error: Error) => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
      rejectCancellation = reject;
    });
    let attempt: CandidateAttempt;
    attempt = {
      engine,
      bytesLoaded: false,
      cancelled: false,
      cancellation,
      nextRequestId: 1,
      pending: new Map(),
      cancel(error) {
        if (attempt.cancelled) return;
        attempt.cancelled = true;
        rejectCandidatePending(attempt, error);
        disposeCandidateWorker(attempt);
        rejectCancellation(error);
      },
    };
    return attempt;
  }

  function validateCandidate(
    session: Session,
    candidate: CandidateAttempt,
  ): Promise<void> {
    return (async () => {
      const bytes = await loadEngine(candidate.engine);
      candidate.bytesLoaded = true;
      assertCandidate(session, candidate);
      const workerUrl = URL.createObjectURL(
        new Blob([WORKER_SOURCE], { type: "text/javascript" }),
      );
      candidate.workerUrl = workerUrl;
      const worker = new Worker(workerUrl);
      candidate.worker = worker;
      bindCandidateWorker(session, candidate, worker);

      const buffer = bytes.slice().buffer;
      await sendCandidateRequest(
        session,
        candidate,
        "init",
        { bytes: buffer, seed: session.seed },
        [buffer],
      );
      assertCandidate(session, candidate);
      const reply = await sendCandidateRequest(session, candidate, "run", {
        sql: "SELECT * FROM users",
      });
      assertCandidate(session, candidate);
      if (!isRecord(reply) || !isRecord(reply.result)) {
        throw new Error(
          "Pagecraft candidate returned an invalid smoke-query result.",
        );
      }
      const result = normalizeQueryResult(reply.result);
      const actualRows = [...result.allRows].sort(
        (left, right) => left.id - right.id,
      );
      const expectedRows = [...session.seed].sort(
        (left, right) => left.id - right.id,
      );
      if (
        !result.ok ||
        JSON.stringify(actualRows) !== JSON.stringify(expectedRows)
      ) {
        throw new Error(
          "Pagecraft candidate failed its lesson-seed smoke query.",
        );
      }
    })();
  }

  function bindCandidateWorker(
    session: Session,
    candidate: CandidateAttempt,
    worker: Worker,
  ): void {
    worker.onmessage = (event: MessageEvent<unknown>) => {
      if (
        !isCurrentCandidate(session, candidate) ||
        candidate.worker !== worker
      )
        return;
      const response = event.data;
      if (
        !isRecord(response) ||
        response.version !== 1 ||
        !Number.isSafeInteger(response.id)
      ) {
        candidate.cancel(
          new Error(
            "Pagecraft candidate returned an invalid protocol message.",
          ),
        );
        return;
      }
      const pending = candidate.pending.get(response.id as number);
      if (
        !pending ||
        (response.type !== pending.expectedType && response.type !== "error")
      ) {
        candidate.cancel(
          new Error("Pagecraft candidate returned an unexpected response."),
        );
        return;
      }
      candidate.pending.delete(response.id as number);
      if (response.type === "error") {
        pending.reject(
          new Error(
            typeof response.error === "string"
              ? response.error
              : "Pagecraft candidate failed.",
          ),
        );
      } else {
        pending.resolve(response);
      }
    };
    worker.onerror = (event) => {
      if (
        !isCurrentCandidate(session, candidate) ||
        candidate.worker !== worker
      )
        return;
      event.preventDefault();
      candidate.cancel(
        new Error(event.message || "Pagecraft candidate Worker failed."),
      );
    };
  }

  function sendCandidateRequest(
    session: Session,
    candidate: CandidateAttempt,
    type: "init" | "run",
    fields: Record<string, unknown>,
    transfer: Transferable[] = [],
  ): Promise<unknown> {
    assertCandidate(session, candidate);
    const worker = candidate.worker;
    if (!worker)
      return Promise.reject(
        new Error("Pagecraft candidate Worker is unavailable."),
      );
    const id = candidate.nextRequestId++;
    const expectedType = type === "init" ? "ready" : "result";
    return new Promise((resolve, reject) => {
      candidate.pending.set(id, { expectedType, resolve, reject });
      try {
        worker.postMessage({ version: 1, id, type, ...fields }, transfer);
      } catch (error) {
        candidate.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  function installCandidate(
    session: Session,
    candidate: CandidateAttempt,
  ): void {
    const worker = candidate.worker;
    const workerUrl = candidate.workerUrl;
    if (!worker || !workerUrl || candidate.pending.size !== 0) {
      throw new Error("Pagecraft candidate is not ready to install.");
    }
    const previousGeneration = session.generation;
    const generation = previousGeneration + 1;
    const changed = new PagecraftStateChangedError(
      "Pagecraft operation was cancelled because the engine was replaced.",
    );
    rejectGenerationWaiters(session, previousGeneration, changed);
    rejectPending(session, changed);
    disposeWorker(session);
    session.generation = generation;
    session.engine = candidate.engine;
    session.lost = false;
    session.starting = undefined;
    session.startingGeneration = undefined;
    session.queue = Promise.resolve();
    session.nextRequestId = candidate.nextRequestId;
    session.worker = worker;
    session.workerGeneration = generation;
    session.workerUrl = workerUrl;
    candidate.worker = undefined;
    candidate.workerUrl = undefined;
    session.candidate = undefined;
    bindActiveWorker(session, generation, worker);
    notify(session, {
      status: "ready",
      result: null,
      error: null,
      notice:
        "Engine replaced with a fresh lesson seed. Previous database changes were discarded.",
    });
  }

  function assertCandidate(
    session: Session,
    candidate: CandidateAttempt,
  ): void {
    if (!isCurrentCandidate(session, candidate)) {
      throw new PagecraftStateChangedError(
        "Pagecraft candidate was cancelled because the session changed.",
      );
    }
  }

  function isCurrentCandidate(
    session: Session,
    candidate: CandidateAttempt,
  ): boolean {
    return (
      !session.disposed &&
      !candidate.cancelled &&
      session.candidate === candidate
    );
  }

  function cancelCandidate(session: Session, error: Error): void {
    const candidate = session.candidate;
    if (!candidate) return;
    session.candidate = undefined;
    forgetCandidateBytes(candidate);
    candidate.cancel(error);
  }

  function forgetCandidateBytes(candidate: CandidateAttempt): void {
    if (!candidate.bytesLoaded) engineBytes.delete(candidate.engine.digest);
  }

  function rejectCandidatePending(
    candidate: CandidateAttempt,
    error: Error,
  ): void {
    for (const pending of candidate.pending.values()) pending.reject(error);
    candidate.pending.clear();
  }

  function disposeCandidateWorker(candidate: CandidateAttempt): void {
    if (candidate.worker) {
      candidate.worker.onmessage = null;
      candidate.worker.onerror = null;
      candidate.worker.terminate();
      candidate.worker = undefined;
    }
    if (candidate.workerUrl) URL.revokeObjectURL(candidate.workerUrl);
    candidate.workerUrl = undefined;
  }

  function failSession(session: Session, error: Error, generation: number): void {
    if (session.disposed || generation !== session.generation) return;
    session.lost = true;
    rejectPending(session, error);
    disposeWorker(session, generation);
    notify(session, {
      status: "error",
      result: null,
      error: error.message,
      notice: "Database state was lost. Reset is required before running SQL again.",
    });
  }

  function stopSession(session: Session): void {
    if (session.disposed) return;
    cancelCandidate(
      session,
      new PagecraftStateChangedError(
        "Pagecraft replacement was cancelled because the session stopped.",
      ),
    );
    const generation = session.generation;
    const error = new PagecraftStateChangedError(
      "Pagecraft operation was cancelled because the session was stopped.",
    );
    loseSession(
      session,
      generation,
      error,
      "Database state was lost after Stop. Reset is required before running SQL again.",
    );
  }

  function withDeadline<T>(
    session: Session,
    generation: number,
    operation: () => Promise<T>,
  ): Promise<T> {
    const startedAt = globalThis.performance?.now() ?? Date.now();
    let rejectTimeout!: (error: PagecraftTimeoutError) => void;
    const timeout = new Promise<never>((_resolve, reject) => {
      rejectTimeout = reject;
    });
    let rejectStateChange!: (error: Error) => void;
    const stateChanged = new Promise<never>((_resolve, reject) => {
      rejectStateChange = reject;
    });
    const waiters = session.operationWaiters.get(generation) ?? new Set();
    waiters.add(rejectStateChange);
    session.operationWaiters.set(generation, waiters);
    const expire = () => {
      const error = new PagecraftTimeoutError(
        `Pagecraft operation exceeded the ${DEFAULT_OPERATION_TIMEOUT_MS / 1000}-second deadline.`,
      );
      loseSession(
        session,
        generation,
        error,
        "Database state was lost after a Pagecraft timeout. Reset is required before running SQL again.",
      );
      return error;
    };
    const timer = setTimeout(() => rejectTimeout(expire()), DEFAULT_OPERATION_TIMEOUT_MS);
    const running = Promise.resolve().then(operation).then((value) => {
      const currentTime = globalThis.performance?.now() ?? Date.now();
      if (currentTime - startedAt >= DEFAULT_OPERATION_TIMEOUT_MS) {
        throw expire();
      }
      return value;
    });
    return Promise.race([running, timeout, stateChanged]).finally(() => {
      clearTimeout(timer);
      waiters.delete(rejectStateChange);
      if (waiters.size === 0) session.operationWaiters.delete(generation);
    });
  }

  function loseSession(
    session: Session,
    generation: number,
    error: Error,
    notice: string,
  ): void {
    if (session.disposed || session.generation !== generation) return;
    session.generation += 1;
    session.lost = true;
    session.starting = undefined;
    session.startingGeneration = undefined;
    rejectGenerationWaiters(session, generation, error);
    rejectPending(session, error);
    disposeWorker(session);
    notify(session, {
      status: "error",
      result: null,
      error: error.message,
      notice,
    });
  }

  function rejectPending(session: Session, error: Error): void {
    for (const pending of session.pending.values()) pending.reject(error);
    session.pending.clear();
  }

  function rejectGenerationWaiters(
    session: Session,
    generation: number,
    error: Error,
  ): void {
    const waiters = session.operationWaiters.get(generation);
    if (!waiters) return;
    session.operationWaiters.delete(generation);
    for (const reject of waiters) reject(error);
  }

  function disposeWorker(session: Session, generation?: number): void {
    if (generation !== undefined && session.workerGeneration !== generation) return;
    session.worker?.terminate();
    session.worker = undefined;
    session.workerGeneration = undefined;
    if (session.workerUrl) URL.revokeObjectURL(session.workerUrl);
    session.workerUrl = undefined;
  }

  function disposeSession(session: Session, status: "disposed"): void {
    if (session.disposed) return;
    cancelCandidate(
      session,
      new PagecraftStateChangedError(
        "Pagecraft replacement was cancelled because the session was disposed.",
      ),
    );
    session.disposed = true;
    const generation = session.generation;
    session.generation += 1;
    session.starting = undefined;
    session.startingGeneration = undefined;
    rejectGenerationWaiters(
      session,
      generation,
      new PagecraftStateChangedError("Pagecraft session has been disposed."),
    );
    notify(session, { status, result: session.snapshot.result, error: null, notice: null });
    disposeWorker(session);
    const error = new Error("Pagecraft session has been disposed.");
    rejectPending(session, error);
  }

  return {
    attach,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const session of sessions.values()) disposeSession(session, "disposed");
      sessions.clear();
    },
  };
}

export function validatePagecraftSeed(seed: unknown): readonly PagecraftRow[] {
  if (!Array.isArray(seed)) throw new Error("Pagecraft seed must be an array of rows.");
  const ids = new Set<number>();
  const rows = seed.map((value) => {
    const row = normalizeRow(value, "seed");
    if (ids.has(row.id)) {
      throw new Error(`Pagecraft seed contains duplicate row id ${row.id}.`);
    }
    ids.add(row.id);
    return row;
  });
  const bytes = new TextEncoder().encode(
    rows.map((row) => `INSERT INTO users VALUES (${row.id}, '${row.name.replaceAll("'", "''")}')`).join(";"),
  ).byteLength;
  if (bytes > MAX_SQL_BYTES) throw new Error("Pagecraft seed exceeds 64 KiB.");
  return Object.freeze(rows);
}

function normalizeQueryResult(value: Record<string, unknown>): PagecraftQueryResult {
  const rows = normalizeRows(value.rows);
  const allRows = normalizeRows(value.allRows);
  const pages = Object.prototype.hasOwnProperty.call(value, "pages")
    ? normalizePages(value.pages)
    : undefined;
  const numberFields = ["heapPages", "indexNodes", "rowsChecked", "walBytes"] as const;
  const numbers = Object.fromEntries(
    numberFields.map((field) => {
      const number = value[field];
      if (!Number.isSafeInteger(number) || (number as number) < 0) {
        throw new Error(`Pagecraft Worker returned an invalid ${field}.`);
      }
      return [field, number];
    }),
  ) as Pick<PagecraftQueryResult, (typeof numberFields)[number]>;
  if (
    typeof value.ok !== "boolean" ||
    typeof value.message !== "string" ||
    typeof value.inTransaction !== "boolean" ||
    typeof value.indexed !== "boolean"
  ) {
    throw new Error("Pagecraft Worker returned an invalid query result.");
  }
  return Object.freeze({
    ok: value.ok,
    message: value.message,
    rows,
    allRows,
    ...(pages === undefined ? {} : { pages }),
    ...numbers,
    inTransaction: value.inTransaction,
    indexed: value.indexed,
  });
}

function normalizePages(value: unknown): readonly PagecraftPage[] {
  if (!Array.isArray(value)) throw new Error("Pagecraft Worker returned invalid pages.");
  return Object.freeze(Array.from(value, normalizePage));
}

function normalizePage(value: unknown): PagecraftPage {
  if (!isRecord(value)) throw new Error("Pagecraft Worker returned an invalid page.");
  const bytes = normalizePageBytes(value.bytes);
  const lower = normalizePageMetadata(value.lower, "lower");
  const upper = normalizePageMetadata(value.upper, "upper");
  const slots = normalizePageMetadata(value.slots, "slots");
  const headerLower = readPageU16(bytes, 4);
  const headerUpper = readPageU16(bytes, 6);
  const headerSlots = (headerLower - 8) / 4;

  if (
    bytes[0] !== 0x50 || bytes[1] !== 0x47 || bytes[2] !== 0x43 || bytes[3] !== 0x31 ||
    lower !== headerLower ||
    upper !== headerUpper ||
    lower < 8 ||
    lower > 256 ||
    upper < lower ||
    upper > 256 ||
    (lower - 8) % 4 !== 0 ||
    slots !== headerSlots
  ) {
    throw new Error("Pagecraft Worker returned inconsistent page metadata.");
  }

  const liveSlotRanges: Array<[start: number, end: number]> = [];
  for (let slot = 0; slot < slots; slot += 1) {
    const descriptor = 8 + slot * 4;
    const start = readPageU16(bytes, descriptor);
    const length = readPageU16(bytes, descriptor + 2);
    if (length === 0) continue;
    const end = start + length;
    if (start < upper || end > 256) {
      throw new Error("Pagecraft Worker returned an out-of-bounds page slot.");
    }
    if (liveSlotRanges.some(([otherStart, otherEnd]) => start < otherEnd && otherStart < end)) {
      throw new Error("Pagecraft Worker returned overlapping page slots.");
    }
    liveSlotRanges.push([start, end]);
  }

  return Object.freeze({ lower, upper, slots, bytes });
}

function normalizePageBytes(value: unknown): readonly number[] {
  if (!Array.isArray(value) || value.length !== 256) {
    throw new Error("Pagecraft Worker returned an invalid page byte array.");
  }
  const bytes = Array.from(value, (byte) => {
    if (!Number.isSafeInteger(byte) || (byte as number) < 0 || (byte as number) > 255) {
      throw new Error("Pagecraft Worker returned an invalid page byte.");
    }
    return byte as number;
  });
  return Object.freeze(bytes);
}

function normalizePageMetadata(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`Pagecraft Worker returned invalid page ${name} metadata.`);
  }
  return value as number;
}

function readPageU16(bytes: readonly number[], offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function normalizeRows(value: unknown): readonly PagecraftRow[] {
  if (!Array.isArray(value)) throw new Error("Pagecraft Worker returned invalid rows.");
  return Object.freeze(value.map((row) => normalizeRow(row, "worker")));
}

function normalizeRow(value: unknown, source: "seed" | "worker"): PagecraftRow {
  if (!isPagecraftRow(value)) {
    const message = source === "seed"
      ? `Pagecraft seed rows require a u32 id and a name up to ${MAX_ROW_NAME_BYTES} UTF-8 bytes.`
      : "Pagecraft Worker returned an invalid row.";
    throw new Error(message);
  }
  return Object.freeze({ id: value.id, name: value.name });
}

function isPagecraftRow(value: unknown): value is PagecraftRow {
  return (
    isRecord(value) &&
    typeof value.id === "number" &&
    Number.isInteger(value.id) &&
    value.id >= 0 &&
    value.id <= MAX_ROW_ID &&
    typeof value.name === "string" &&
    new TextEncoder().encode(value.name).byteLength <= MAX_ROW_NAME_BYTES
  );
}

async function digestBytes(bytes: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error("Web Crypto is required to verify the Pagecraft engine asset.");
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes.slice().buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runtimeFailure(error: unknown): RuntimeResult {
  if (error instanceof PagecraftTimeoutError) {
    return { kind: "timeout", details: error.message };
  }
  if (error instanceof PagecraftStateChangedError) {
    return { kind: "cancelled", details: error.message };
  }
  return { kind: "runtime-error", details: errorMessage(error) };
}

function assertGeneration(session: Session, generation: number): void {
  if (session.generation !== generation) {
    throw new PagecraftStateChangedError(
      "Pagecraft operation was cancelled because the session state changed.",
    );
  }
}

class PagecraftStateChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PagecraftStateChangedError";
  }
}

class PagecraftTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PagecraftTimeoutError";
  }
}
