import { mountWorkbench, openBrowserStore } from "../../src/index.ts";
import { createRustPlaygroundRuntime } from "../../src/modules/rust/playground.ts";

const harness = `
#[cfg(test)]
mod checks {
    use super::sum_even;

    #[test]
    fn zero() { assert_eq!(sum_even(0), 0); }

    #[test]
    fn one() { assert_eq!(sum_even(1), 0); }

    #[test]
    fn six() { assert_eq!(sum_even(6), 12); }

    #[test]
    fn seven() { assert_eq!(sum_even(7), 12); }

    #[test]
    fn thousand() { assert_eq!(sum_even(1000), 250500); }
}`;

const expectedTests = [
  "checks::zero",
  "checks::one",
  "checks::six",
  "checks::seven",
  "checks::thousand",
];

const rustRuntime = createRustPlaygroundRuntime({
  edition: "2024",
  harness,
  expectedTests,
});

async function mountExamples(): Promise<void> {
  let store: Awaited<ReturnType<typeof openBrowserStore>> | null = null;
  let storageError: string | null = null;

  try {
    store = await openBrowserStore({
      databaseName: "tutorial-workbench-rust-playground-example",
    });
  } catch (error) {
    storageError =
      error instanceof Error
        ? error.message
        : "Browser storage is unavailable.";
  }

  const common = {
    courseId: "rust-playground-example",
    courseRevision: 1,
    exerciseRevision: 1,
    store,
    storageError,
  };

  const mounted = await Promise.all([
    mountWorkbench({
      ...common,
      element: requiredElement("example"),
      blockId: "example",
      initialSource: 'fn main() { println!("42"); }',
      runtime: {
        ...rustRuntime,
        check: undefined,
        format: undefined,
      },
    }),
    mountWorkbench({
      ...common,
      element: requiredElement("even-sum"),
      blockId: "even-sum",
      initialSource: "pub fn sum_even(limit: u32) -> u32 { limit }",
      checkRevision: 1,
      runtime: {
        ...rustRuntime,
        run: undefined,
      },
    }),
  ]);

  window.addEventListener(
    "pagehide",
    (event) => {
      if (event.persisted) return;

      mounted.forEach((workbench) => workbench.dispose());
    },
  );
}

function requiredElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing workbench mount point: ${id}`);
  return element;
}

void mountExamples().catch((error: unknown) => {
  const message = requiredElement("setup-error");
  message.textContent = `Unable to mount the example: ${error instanceof Error ? error.message : "unknown error"}`;
  message.hidden = false;
});
