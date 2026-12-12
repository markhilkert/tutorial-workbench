import { mountWorkbench, openBrowserStore } from "../../src/index.ts";
import type { VerificationEvidence } from "../../src/workbench/types.ts";

const courseId = "runtime-ownership-acceptance";
const source = "SELECT 1";
const evidence = (executionKey: string): VerificationEvidence => ({
  passed: true,
  source,
  exerciseRevision: 1,
  checkRevision: 2,
  executionKey,
  evidence: { result: "passed" },
});
async function start() {
  const store = await openBrowserStore({ databaseName: courseId });

  for (const blockId of ["matching", "changed"]) {
    await store.saveDraft({
      courseId,
      courseRevision: 1,
      blockId,
      exerciseRevision: 1,
      source,
      expectedRevision: 0,
      verification: evidence("harness-a") as VerificationEvidence & {
        passed: true;
      },
    });
  }

  const checkRequests: unknown[] = [];
  const checkRuntime = (executionKey: string) => ({
    languageId: "synthetic",
    check: {
      executionKey,
      execute: async (request: {
        source: string;
        exerciseRevision: number;
        checkRevision: number;
      }) => {
        checkRequests.push({ ...request });
        return {
          kind: "success",
          verification: {
            ...evidence(executionKey),
            source: request.source,
            exerciseRevision: request.exerciseRevision,
            checkRevision: request.checkRevision,
          },
        };
      },
    },
  });

  const common = {
    courseId,
    courseRevision: 1,
    exerciseRevision: 1,
    initialSource: source,
    store,
  };
  await Promise.all([
    mountWorkbench({
      ...common,
      element: document.getElementById("run-only")!,
      blockId: "run-only",
      runtime: {
        languageId: "sql",
        run: async ({ source: submitted }: { source: string }) => ({
          kind: "success",
          stdout: submitted,
        }),
        format: async ({ source: submitted }: { source: string }) => ({
          kind: "success",
          source: submitted.trim(),
        }),
      },
    }),
    mountWorkbench({
      ...common,
      element: document.getElementById("matching")!,
      blockId: "matching",
      checkRevision: 2,
      runtime: checkRuntime("harness-a"),
    }),
    mountWorkbench({
      ...common,
      element: document.getElementById("changed")!,
      blockId: "changed",
      checkRevision: 2,
      runtime: checkRuntime("harness-b"),
    }),
  ]);

  Object.assign(window, {
    runtimeOwnership: {
      checkRequests: () => checkRequests,
      loadRunOnly: () => store.loadDraft(courseId, "run-only"),
      remountRunOnly: () =>
        mountWorkbench({
          ...common,
          element: document.getElementById("run-only")!,
          blockId: "run-only",
          runtime: {
            languageId: "sql",
            run: async ({ source: submitted }: { source: string }) => ({
              kind: "success",
              stdout: submitted,
            }),
          },
        }),
      exportBackup: () => store.exportCourseBackup(courseId, 1),
    },
  });
  document.documentElement.dataset.ready = "true";
}

void start();
