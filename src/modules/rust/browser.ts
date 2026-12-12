import type {
  BrowserCourseModule,
  BrowserRuntimeModule,
} from "../../authoring/modules.ts";
import type { RustPlaygroundRuntimeOptions } from "./playground.ts";
import { createRustPlaygroundRuntime } from "./playground.ts";

export function createBrowserModule(): BrowserRuntimeModule {
  return {
    id: "rust-playground",
    version: "1",
    frameworkApiVersion: 1,
    courseNotices: [
      "Run, Check and Format send the editable Rust source to the public Rust Playground. Network access is required.",
    ],
    createCourse(): BrowserCourseModule {
      return {
        mountBlock({ block }) {
          if (block.moduleId !== "rust-playground") {
            throw new Error(
              `Rust Playground cannot mount module "${block.moduleId}".`,
            );
          }
          return {
            runtime: createRustPlaygroundRuntime(
              block.moduleOptions as unknown as RustPlaygroundRuntimeOptions,
            ),
            dispose() {},
          };
        },
        dispose() {},
      };
    },
  };
}
