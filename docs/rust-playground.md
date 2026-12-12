# Rust Playground integration

The Rust runtime connects an editable workbench to the public Rust Playground. The browser sends source only when a learner chooses Run, Check, or Format. A Check request includes the author-supplied test harness with the learner's source. A network connection is required; this runtime does not use an account or store progress at Playground.

## Run the example

Use the Node and npm versions pinned by this repository. Install the locked, project-local dependencies and start the local example server:

```sh
npm ci
node tests/serve.mjs
```

Open `http://127.0.0.1:4173/author-example.html`. The example has a Run block that prints `42` and an editable `sum_even` exercise. Check runs the inclusive cases 0, 1, 6, 7, and 1000, which should return 0, 0, 12, 12, and 250500. The draft store uses this browser's IndexedDB; it is independent from Playground execution. No Rust toolchain or global JavaScript package is needed for this browser example.

## Mount Rust blocks

Import the generic workbench and the separate Rust runtime from the project source. This snippet uses direct repository imports; adjust the relative paths for your authoring entry:

```ts
import { mountWorkbench, openBrowserStore } from "../../src/index.ts";
import { createRustPlaygroundRuntime } from "../../src/modules/rust/playground.ts";

const runtime = createRustPlaygroundRuntime({
  edition: "2024",
  harness: rustTestHarness,
  expectedTests: [
    "checks::zero",
    "checks::one",
    "checks::six",
    "checks::seven",
    "checks::thousand",
  ],
});
const store = await openBrowserStore({ databaseName: "my-course-progress" });

const mounted = await mountWorkbench({
  element: exerciseElement,
  courseId: "my-course",
  courseRevision: 1,
  blockId: "inclusive-even-sum",
  exerciseRevision: 1,
  checkRevision: 1,
  initialSource: "pub fn sum_even(limit: u32) -> u32 { limit }",
  runtime,
  store,
});
```

Put the author-supplied `#[test]` harness in `harness`, and list every expected fully qualified Rust test name in `expectedTests`. The runtime assembles Check input; learners edit only `initialSource`. Run does not verify an exercise. A complete Check report is bound to the edited source, exercise and check revisions, and runtime configuration. Recreate the runtime and update the check revision when changing the harness or expected tests; earlier evidence will no longer count as current.

For an authored course block, Rust `runtimeOptions.run: false` hides Run for a function or library exercise. It requires `checkRevision`, `harnessFile`, and `expectedTests`; Check submits the learner source with that harness, and Format remains available. Omitting `run` preserves the existing Run behavior.

The runtime owns the Check execution identity; the mount needs only `checkRevision`. Use the returned runtime directly for blocks that offer Run, Check, and Format. For a Run-only block, omit `checkRevision` and pass a copy with `check: undefined` and `format: undefined`, as `examples/rust-playground/main.ts` does. For controlled removal, await each mount's `prepareDeparture()` before `dispose()` and store closure; keep editing/export available if it returns `unavailable`. The example's `pagehide` disposal is best effort and does not confirm a final write.

The browser module supports Rust editions 2021 and 2024, stable channel, debug mode, and a 30-second per-request deadline. It sends requests to Playground only after a learner action and does not need local Cargo or `rustc`. It does not compile Cargo projects or dependencies, and Stop cancels local waiting without claiming to stop remote work. Syntax highlighting and course packaging are separate features.
