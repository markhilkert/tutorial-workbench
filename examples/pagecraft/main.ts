import { mountWorkbench, openBrowserStore } from "../../src/index.ts";
import pagecraftEngineBase64 from "../../src/modules/pagecraft/pagecraft.wasm";
import {
  createPagecraftCourse,
  mountPagecraftResultView,
  PAGECRAFT_ENGINE_DIGEST,
} from "../../src/modules/pagecraft/index.ts";

const engineBytes = Uint8Array.from(atob(pagecraftEngineBase64), (byte) =>
  byte.charCodeAt(0),
);
const engine = {
  digest: PAGECRAFT_ENGINE_DIGEST,
  async loadBytes() {
    return engineBytes;
  },
};
const course = createPagecraftCourse();
const seed = [{ id: 7, name: "Ada" }];
const blocks = [
  course.attach({ sessionId: "lab", lifetime: "course", seed, engine }),
  course.attach({ sessionId: "lab", lifetime: "course", seed, engine }),
];

async function mountExample(): Promise<void> {
  let store: Awaited<ReturnType<typeof openBrowserStore>> | null = null;
  let storageError: string | null = null;
  try {
    store = await openBrowserStore({
      databaseName: "tutorial-workbench-pagecraft-example",
    });
  } catch (error) {
    storageError = error instanceof Error ? error.message : "Browser storage is unavailable.";
  }

  const blockIds = ["query-one", "query-two"];
  const sources = [
    "SELECT * FROM users WHERE id = 7",
    "SELECT * FROM users WHERE id = 7",
  ];
  const workbenches = await Promise.all(
    blocks.map((block, index) =>
      mountWorkbench({
        element: requiredElement(`${blockIds[index]}-workbench`),
        courseId: "pagecraft-worker-example",
        courseRevision: 1,
        blockId: blockIds[index],
        exerciseRevision: 1,
        initialSource: sources[index],
        runtime: block.runtime,
        store,
        storageError,
      }),
    ),
  );
  const resultViews = blocks.map((block, index) =>
    mountPagecraftResultView({
      element: requiredElement(`${blockIds[index]}-result`),
      blockId: blockIds[index],
      block,
    }),
  );

  window.addEventListener(
    "pagehide",
    (event) => {
      if (event.persisted) return;

      workbenches.forEach((workbench) => workbench.dispose());
      resultViews.forEach((view) => view.dispose());
      blocks.forEach((block) => block.dispose());
      course.dispose();
    },
  );
}

function requiredElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing Pagecraft mount point: ${id}`);
  return element;
}

void mountExample().catch((error: unknown) => {
  course.dispose();
  const message = requiredElement("setup-error");
  message.textContent = `Unable to mount the Pagecraft example: ${error instanceof Error ? error.message : "unknown error"}`;
  message.hidden = false;
});
