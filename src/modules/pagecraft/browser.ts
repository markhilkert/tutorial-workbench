import type { BrowserRuntimeModule } from "../../authoring/modules.ts";
import { mountPagecraftResultView } from "./resultView.ts";
import { createPagecraftCourse, PAGECRAFT_ENGINE_DIGEST } from "./session.ts";
import { validatePagecraftRuntimeOptions } from "./options.ts";

export function createBrowserModule(): BrowserRuntimeModule {
  return {
    id: "pagecraft",
    version: "1",
    frameworkApiVersion: 1,
    courseNotices: [
      "SQL lab state is temporary and resets when you reload the course.",
    ],
    createCourse({ loadAssetBytes }) {
      const course = createPagecraftCourse();
      const engine = {
        digest: PAGECRAFT_ENGINE_DIGEST,
        loadBytes() {
          return loadAssetBytes("pagecraft.wasm");
        },
      };
      return {
        mountBlock({ block, resultElement }) {
          if (block.moduleId !== "pagecraft") {
            throw new Error(
              `Pagecraft cannot mount module "${block.moduleId}".`,
            );
          }
          const options = validatePagecraftRuntimeOptions(block.moduleOptions);
          const mounted = course.attach({ ...options, engine });
          const resultView = mountPagecraftResultView({
            element: resultElement,
            blockId: block.id,
            block: mounted,
          });
          return {
            runtime: mounted.runtime,
            describeResultForChat: resultView.describeResultForChat,
            dispose() {
              resultView.dispose();
              mounted.dispose();
            },
          };
        },
        dispose() {
          course.dispose();
        },
      };
    },
  };
}
