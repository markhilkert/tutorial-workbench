import { mountWorkbench } from "../../src/index.ts";
import { createRustPlaygroundRuntime } from "../../src/modules/rust/playground.ts";
import type {
  WorkbenchEditorFactoryOptions,
  WorkbenchEditor,
} from "../../src/workbench/types.ts";

const harness = `
#[cfg(test)]
mod checks {
    use super::sum_even;
    #[test] fn zero() { assert_eq!(sum_even(0), 0); }
    #[test] fn one() { assert_eq!(sum_even(1), 0); }
    #[test] fn six() { assert_eq!(sum_even(6), 12); }
    #[test] fn seven() { assert_eq!(sum_even(7), 12); }
    #[test] fn thousand() { assert_eq!(sum_even(1000), 250500); }
}`;
const expectedTests = [
  "checks::zero", "checks::one", "checks::six", "checks::seven", "checks::thousand",
];
const pending: {
  url: string;
  body: Record<string, unknown>;
  resolve: (response: Response) => void;
}[] = [];

const fetchImpl: typeof fetch = (input, init) =>
  new Promise((resolve) => {
    pending.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      resolve,
    });
  });

function textareaEditor({
  container,
  initialSource,
  label,
  onSourceChange,
}: WorkbenchEditorFactoryOptions): WorkbenchEditor {
  const textarea = document.createElement("textarea");
  textarea.setAttribute("aria-label", label);
  textarea.value = initialSource;
  textarea.addEventListener("input", () => onSourceChange(textarea.value));
  container.append(textarea);
  return {
    getSource: () => textarea.value,
    replaceSource: (source) => { textarea.value = source; },
    destroy: () => textarea.remove(),
  };
}

const runtime = createRustPlaygroundRuntime({ edition: "2024", harness, expectedTests, fetchImpl });
const common = {
  courseId: "rust-browser-fixture",
  courseRevision: 1,
  exerciseRevision: 1,
  store: null,
  enhancedEditor: textareaEditor,
};
const ready = Promise.all([
  mountWorkbench({
    ...common,
    element: document.getElementById("example")!,
    blockId: "example",
    initialSource: 'fn main() { println!("42"); }',
    runtime: {
      ...runtime,
      check: undefined,
    },
  }),
  mountWorkbench({
    ...common,
    element: document.getElementById("exercise")!,
    blockId: "even-sum",
    initialSource: "pub fn sum_even(limit: u32) -> u32 { limit }",
    checkRevision: 1,
    runtime: {
      ...runtime,
      run: undefined,
    },
  }),
]);

(window as unknown as { rustFixture: unknown }).rustFixture = {
  ready,
  pending: () => pending.map(({ url, body }) => ({ url, body })),
  replyNext: (value: unknown) => {
    const next = pending.shift();
    if (!next) throw new Error("No pending Rust request");
    next.resolve(new Response(JSON.stringify(value), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
  },
};
