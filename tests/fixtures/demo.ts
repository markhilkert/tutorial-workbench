import { mountWorkbench, openBrowserStore } from "../../src/index.ts";
import type {
  WorkbenchEditor,
  WorkbenchEditorFactoryOptions,
} from "../../src/workbench/types.ts";

type Action = "run" | "check" | "format";
type Pending = {
  blockId: string;
  action: Action;
  source: string;
  resolve: (result: unknown) => void;
};
const pending: Pending[] = [];
const cancellationCalls: string[] = [];
const courseId = new URLSearchParams(location.search).get("course") ?? "sample";
const courseRevision = Number(
  new URLSearchParams(location.search).get("revision") ?? "1",
);

function runtime(blockId: string) {
  const parameters = new URLSearchParams(location.search);
  const formatAvailable = !parameters.has("noformat");
  const value = {
    languageId: "unfamiliar-synthetic",
    run: ({ source }: { source: string }) =>
      new Promise((resolve) =>
        pending.push({ blockId, action: "run", source, resolve }),
      ),
    check: {
      executionKey: "synthetic-v1",
      execute: ({ source }: { source: string }) =>
        new Promise((resolve) =>
          pending.push({ blockId, action: "check", source, resolve }),
        ),
    },
    ...(formatAvailable
      ? {
          format: ({ source }: { source: string }) =>
            new Promise((resolve) =>
              pending.push({ blockId, action: "format", source, resolve }),
            ),
        }
      : {}),
  };
  if (!parameters.has("nocancel"))
    Object.assign(value, {
      cancel: () => {
        cancellationCalls.push(blockId);
        if (parameters.has("throwcancel"))
          throw new Error("Synthetic cancellation hook failure.");
      },
    });
  return value;
}

function silentReplacementEditor({
  container,
  initialSource,
  label,
  onSourceChange,
}: WorkbenchEditorFactoryOptions): WorkbenchEditor {
  const textarea = document.createElement("textarea");
  textarea.setAttribute("aria-label", label);
  textarea.spellcheck = false;
  textarea.value = initialSource;
  const onInput = () => onSourceChange(textarea.value);
  textarea.addEventListener("input", onInput);
  container.append(textarea);

  return {
    getSource: () => textarea.value,
    replaceSource: (source) => {
      textarea.value = source;
    },
    destroy: () => {
      textarea.removeEventListener("input", onInput);
      textarea.remove();
    },
  };
}

async function replacementWhileLoading() {
  const host = document.createElement("div");
  document.body.append(host);
  let releaseLoad!: (value: unknown) => void;
  const delayedLoad = new Promise((resolve) => {
    releaseLoad = resolve;
  });
  let loadStarted = false;
  const delayedStore = {
    loadDraft: () => {
      loadStarted = true;
      return delayedLoad;
    },
    saveDraft: async () => ({ status: "saved", revision: 1 }),
    close: () => {},
  };
  const immediateStore = {
    loadDraft: async () => null,
    saveDraft: async () => ({ status: "saved", revision: 1 }),
    close: () => {},
  };
  const options = {
    element: host,
    courseId: "sample",
    courseRevision: 1,
    exerciseRevision: 1,
    checkRevision: 1,
    runtime: runtime("replacement"),
  };
  let oldSettled = false;
  const oldMount = mountWorkbench({
    ...options,
    blockId: "late",
    initialSource: "old",
    store: delayedStore,
  }).then((value) => {
    oldSettled = true;
    return value;
  });
  await mountWorkbench({
    ...options,
    blockId: "replacement",
    initialSource: "new",
    store: immediateStore,
  });
  const oldSettledBeforeRelease = oldSettled;
  releaseLoad({
    courseId: "sample",
    blockId: "late",
    courseRevision: 1,
    exerciseRevision: 1,
    source: "stale",
    revision: 1,
    alternatives: [],
  });
  const oldHandle = await oldMount;
  const oldDepartureStatus = (await oldHandle.prepareDeparture()).status;
  const group = host.querySelector('[role="group"]');
  const editor = group?.querySelector('[role="textbox"]');
  const result = {
    loadStarted,
    oldSettledBeforeRelease,
    oldDepartureStatus,
    groupLabel: group?.getAttribute("aria-label"),
    editorText: editor?.textContent,
  };
  host.remove();
  return result;
}

async function start() {
  const storageMode = new URLSearchParams(location.search).get("storage");
  const editorMode = new URLSearchParams(location.search).get("editor");
  const enhancedEditor =
    editorMode === "fail"
      ? () => {
          throw new Error("Synthetic editor initialization failure");
        }
      : editorMode === "silent-replacement"
        ? silentReplacementEditor
        : undefined;
  let releaseNextSave: (() => void) | undefined;
  let savePaused = false;
  let releaseNextLoad: (() => void) | undefined;
  let loadPaused = false;
  let releaseNextResolve: (() => void) | undefined;
  let resolvePaused = false;
  let releaseNextStage: (() => void) | undefined;
  let stagePaused = false;
  const originalIndexedDB = Object.getOwnPropertyDescriptor(
    window,
    "indexedDB",
  );
  if (storageMode === "failopen") {
    Object.defineProperty(window, "indexedDB", {
      configurable: true,
      value: {
        open: () => {
          throw new DOMException("Synthetic storage denial", "SecurityError");
        },
      },
    });
  }
  let store;
  let storageError: string | null = null;
  try {
    store = await openBrowserStore({ databaseName: "workbench-acceptance" });
  } catch (error) {
    storageError = String(error);
    store = null;
  } finally {
    if (originalIndexedDB)
      Object.defineProperty(window, "indexedDB", originalIndexedDB);
  }
  const mounted = await Promise.all(
    ["first", "second"].map((blockId) =>
      mountWorkbench({
        element: document.getElementById(blockId)!,
        courseId,
        courseRevision,
        blockId,
        exerciseRevision: 1,
        checkRevision: 1,
        initialSource: blockId === "first" ? "one" : "two",
        runtime: runtime(blockId),
        store,
        storageError,
        enhancedEditor,
      }),
    ),
  );

  let navigationHost: HTMLElement | undefined;
  let navigationMounted: Awaited<ReturnType<typeof mountWorkbench>> | undefined;
  let navigationBlockId: string | undefined;
  async function mountNavigation(blockId: string) {
    if (!navigationHost)
      throw new Error("Navigation host was not initialized.");
    navigationMounted = await mountWorkbench({
      element: navigationHost,
      courseId,
      courseRevision,
      blockId,
      exerciseRevision: 1,
      checkRevision: 1,
      initialSource: blockId === "nav-a" ? "starter A" : "starter B",
      runtime: runtime(blockId),
      store,
      storageError,
      enhancedEditor,
    });
    navigationBlockId = blockId;
  }

  async function navigateTo(blockId: string, discard = false) {
    if (!navigationMounted) throw new Error("Navigation has not started.");
    const status = discard
      ? "discarded"
      : (await navigationMounted.prepareDeparture()).status;
    if (status === "unavailable") {
      return { navigated: false, status, blockId: navigationBlockId };
    }
    navigationMounted.dispose();
    await mountNavigation(blockId);
    return { navigated: true, status, blockId: navigationBlockId };
  }

  Object.assign(window, {
    demo: {
      replacementWhileLoading,
      openFailed: storageError !== null,
      failNextIndexedDBPut: () => {
        const originalPut = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
          IDBObjectStore.prototype.put = originalPut;
          throw new DOMException(
            "Synthetic quota failure",
            "QuotaExceededError",
          );
        };
      },
      failNextExport: () => {
        if (!store?.exportCourseBackup)
          throw new Error("No course backup exporter to fail.");
        const originalExport = store.exportCourseBackup;
        store.exportCourseBackup = async (id, revision) => {
          store.exportCourseBackup = originalExport;
          throw new Error(`Synthetic export failure for ${id}/${revision}`);
        };
      },
      pauseNextSave: () => {
        if (!store) throw new Error("No browser store to pause.");
        const originalSave = store.saveDraft;
        store.saveDraft = (draft) => {
          store.saveDraft = originalSave;
          savePaused = true;
          return new Promise((resolve, reject) => {
            releaseNextSave = () => {
              savePaused = false;
              originalSave(draft).then(resolve, reject);
            };
          });
        };
      },
      savePaused: () => savePaused,
      releaseSave: () => {
        const release = releaseNextSave;
        releaseNextSave = undefined;
        release?.();
      },
      pauseNextLoad: () => {
        if (!store) throw new Error("No browser store to pause.");
        const originalLoad = store.loadDraft;
        store.loadDraft = (...args) => {
          store.loadDraft = originalLoad;
          loadPaused = true;
          return new Promise((resolve, reject) => {
            releaseNextLoad = () => {
              loadPaused = false;
              originalLoad(...args).then(resolve, reject);
            };
          });
        };
      },
      loadPaused: () => loadPaused,
      failNextLoad: () => {
        if (!store) throw new Error("No browser store to fail.");
        const originalLoad = store.loadDraft;
        store.loadDraft = async () => {
          store.loadDraft = originalLoad;
          throw new Error("Synthetic draft confirmation failure.");
        };
      },
      returnInvalidNextLoad: () => {
        if (!store) throw new Error("No browser store to fail.");
        const originalLoad = store.loadDraft;
        store.loadDraft = async (...args) => {
          store.loadDraft = originalLoad;
          const draft = await originalLoad(...args);
          return draft ? { ...draft, revision: -1 } : null;
        };
      },
      corruptNextLoadedEvidence: (mode: "getter" | "bigint") => {
        if (!store) throw new Error("No browser store to alter.");
        const originalLoad = store.loadDraft;
        store.loadDraft = async (...args) => {
          store.loadDraft = originalLoad;
          const draft = await originalLoad(...args);
          const evidence = draft?.verification?.evidence;
          if (
            !evidence ||
            typeof evidence !== "object" ||
            Array.isArray(evidence)
          ) {
            throw new Error("Expected object evidence in the stored draft.");
          }
          if (mode === "getter") {
            Object.defineProperty(evidence, "malformed", {
              enumerable: true,
              get: () => {
                throw new Error("Synthetic nested evidence getter failure.");
              },
            });
          } else {
            Object.assign(evidence, { malformed: 1n });
          }
          return draft;
        };
      },
      disableAlternativeStaging: () => {
        if (!store) throw new Error("No browser store to alter.");
        Object.assign(store, { stageDraftAlternative: undefined });
      },
      releaseLoad: () => {
        const release = releaseNextLoad;
        releaseNextLoad = undefined;
        release?.();
      },
      pauseNextResolve: () => {
        if (!store?.resolveDraft)
          throw new Error("No draft resolver to pause.");
        const originalResolve = store.resolveDraft;
        store.resolveDraft = (choice) => {
          store.resolveDraft = originalResolve;
          resolvePaused = true;
          return new Promise((resolve, reject) => {
            releaseNextResolve = () => {
              resolvePaused = false;
              originalResolve(choice).then(resolve, reject);
            };
          });
        };
      },
      pauseNextStage: () => {
        if (!store?.stageDraftAlternative)
          throw new Error("No draft alternative staging to pause.");
        const originalStage = store.stageDraftAlternative;
        store.stageDraftAlternative = (candidate) => {
          store.stageDraftAlternative = originalStage;
          stagePaused = true;
          return new Promise((resolve, reject) => {
            releaseNextStage = () => {
              stagePaused = false;
              originalStage(candidate).then(resolve, reject);
            };
          });
        };
      },
      stagePaused: () => stagePaused,
      releaseStage: () => {
        const release = releaseNextStage;
        releaseNextStage = undefined;
        release?.();
      },
      failNextResolve: () => {
        if (!store?.resolveDraft) throw new Error("No draft resolver to fail.");
        const originalResolve = store.resolveDraft;
        store.resolveDraft = async () => {
          store.resolveDraft = originalResolve;
          return {
            status: "invalid",
            reason: "alternative-index-out-of-range",
          };
        };
      },
      resolvePaused: () => resolvePaused,
      releaseResolve: () => {
        const release = releaseNextResolve;
        releaseNextResolve = undefined;
        release?.();
      },
      newStore: (databaseName = "workbench-acceptance") =>
        openBrowserStore({ databaseName }),
      pending: () =>
        pending.map(({ blockId, action, source }) => ({
          blockId,
          action,
          source,
        })),
      complete: (blockId: string, action: Action, result: unknown) => {
        const index = pending.findIndex(
          (item) => item.blockId === blockId && item.action === action,
        );
        if (index < 0) throw new Error(`No pending ${action} for ${blockId}`);
        pending.splice(index, 1)[0].resolve(result);
      },
      completeSource: (
        blockId: string,
        action: Action,
        source: string,
        result: unknown,
      ) => {
        const index = pending.findIndex(
          (item) =>
            item.blockId === blockId &&
            item.action === action &&
            item.source === source,
        );
        if (index < 0)
          throw new Error(`No pending ${action} for ${blockId}/${source}`);
        pending.splice(index, 1)[0].resolve(result);
      },
      cancellationCalls: () => [...cancellationCalls],
      startNavigation: async () => {
        if (navigationHost) throw new Error("Navigation already started.");
        navigationHost = document.createElement("div");
        navigationHost.id = "navigation-host";
        document.body.append(navigationHost);
        await mountNavigation("nav-a");
      },
      navigateTo,
      prepareDeparture: (blockId: string) =>
        mounted[blockId === "first" ? 0 : 1].prepareDeparture(),
      dispose: (blockId: string) =>
        mounted[blockId === "first" ? 0 : 1].dispose(),
    },
  });
  document.documentElement.dataset.ready = "true";
}

start();
