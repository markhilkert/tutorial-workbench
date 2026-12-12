# Interactive course authoring

This guide accompanies `tutorial-workbench@0.11.0`. The package includes two original examples. `examples/first-course/` introduces the format-3 prediction block and links it to a later offline query. `examples/interactive-course/` demonstrates prose, Rust Run and Check blocks, guidance, a Pagecraft SQL lab, and a downloadable checkpoint.

## Try the first course

Copy the small course from a consumer install root, validate it, and build a standalone reader.

```sh
cp -R ./node_modules/tutorial-workbench/examples/first-course ./first-course
./node_modules/.bin/tutorial validate ./first-course ./first-course/registry.mjs
./node_modules/.bin/tutorial build ./first-course ./first-course-standalone ./first-course/registry.mjs --standalone
```

Open `first-course-standalone/index.html`. The editable prediction is attached to the later `find-name` activity in `course.json`. The SQL query runs against synthetic rows in the bundled Pagecraft browser Worker. The result gives the learner a concrete answer to compare with the saved prediction. The example uses no network service, account, or local Rust toolchain.

## Build the complete interactive example

The complete example selects both optional authoring modules in `registry.mjs`. Run its copied shell commands from a consumer install root, the directory containing `node_modules`.

```sh
cp -R ./node_modules/tutorial-workbench/examples/interactive-course ./interactive-course
./node_modules/.bin/tutorial validate ./interactive-course ./interactive-course/registry.mjs
./node_modules/.bin/tutorial build ./interactive-course ./interactive-hosted ./interactive-course/registry.mjs
./node_modules/.bin/tutorial build ./interactive-course ./interactive-standalone ./interactive-course/registry.mjs --standalone
```

The hosted output contains separate files. The standalone output is one movable `index.html`. Neither build needs the framework source checkout, a global `tutorial` command, Cargo, `rustc`, or runtime network access. The Rust browser actions contact Rust Playground only when a learner selects Run, Check, or Format. The SQL activity runs in the bundled Pagecraft Worker. Its query result includes the engine's actual page bytes and page metadata for inspection. The checkpoint downloads the exact authored bytes.

The example's registry imports only `tutorial-workbench/modules/rust` and `tutorial-workbench/modules/pagecraft`. A registry is trusted build-time code. Its imports and preparation hooks run during validation and builds and may have side effects. Register only modules the course uses.

## IDs and revisions

Choose stable course, chapter, and block IDs before sharing a course. IDs appear in links and identify browser progress. Keep them stable when titles or prose change, and do not reuse an ID for a different lesson. The small example uses `first-course`, `first-question`, `guess-name`, and `find-name`. The complete example uses `interactive-course`, `basics`, and block IDs such as `greet` and `people-sql`.

The manifest's `revision` identifies the course content version. Rust exercise blocks also have `exerciseRevision` for the learner task and `checkRevision` for the Check behavior and expected tests. The nested `guidance.revision` identifies the hints and solution. Increment the relevant revision when its behavior or content changes so saved progress and verification evidence are not mistaken for a different version.

## Authored runtime settings

Rust block settings belong in `runtimeOptions`. The `hello-rust` block selects edition 2024 and has no Check configuration, so it offers Run only. The `greet` exercise sets `run: false`, supplies `harnessFile` and `expectedTests`, and has a Check revision, so it offers Check without Run. Format is also available in the browser editor. Rust source is sent to the configured Rust Playground service only after a learner selects Run, Check, or Format. Validation and build do not contact that service.

The Pagecraft `people-sql` block sets a `sessionId`, chooses `lifetime: "course"`, and seeds a synthetic Ada row. Its SQL runs in the bundled browser engine after the learner selects Run. The result view can inspect actual page bytes and lower, upper, and slot metadata one page at a time. A query with no matching rows or an ordinary SQL error can still return database pages. Successful queries show the `Heap pages` query-work counter separately from the `Database pages available to inspect` count. Failed SQL shows returned pages without implying a page scan. The inspector validates physical page layout before display, not every row payload's semantic contents. Page bytes describe that query result, so a retained result shown while another query runs is labelled previous. Pagecraft blocks share a session only when their `sessionId`, seed, lifetime, and engine match. A course-lifetime session survives one block's disposal while another block uses it. A block-lifetime session ends when its final block is released.

## Progress and privacy

The reader keeps drafts, exercise verification, and guidance reveals in browser storage associated with the course origin. Hosting the same files elsewhere does not move or synchronize that progress. A learner can export and import a course backup when they need to move it. Generated static files do not contain learner progress. No remote progress service is used by default.

## Verify the Rust solution locally

The complete example's Rust Check uses Rust Playground when a learner selects Check. Course authors can also verify the included starter and solution locally with an already installed `rustc`. This optional check does not install a toolchain. Run it from the consumer install root after copying the example. The manifest declares `solution.rs` as `greet.guidance.solution.source` and `greet-tests.rs` as the Check harness. The command joins those exact files and verifies both outcomes. The shown solution passes exactly `checks::greets`, and the intentionally incomplete starter fails that same test.

```sh
(
set -eu
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' 0
cat ./interactive-course/solution.rs ./interactive-course/greet-tests.rs > "$temporary/greet-check.rs"
rustc --edition=2024 --test "$temporary/greet-check.rs" -o "$temporary/greet-check"
if "$temporary/greet-check" > "$temporary/solution-output" 2>&1; then
  cat "$temporary/solution-output"
else
  cat "$temporary/solution-output"
  exit 1
fi
grep -Fqx 'running 1 test' "$temporary/solution-output"
grep -Fqx 'test checks::greets ... ok' "$temporary/solution-output"
grep -Eq '^test result: ok\. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in [0-9.]+s$' "$temporary/solution-output"
cat ./interactive-course/greet.rs ./interactive-course/greet-tests.rs > "$temporary/starter-check.rs"
rustc --edition=2024 --test "$temporary/starter-check.rs" -o "$temporary/starter-check"
if "$temporary/starter-check" > "$temporary/starter-output" 2>&1; then
  cat "$temporary/starter-output"
  printf '%s\n' 'The starter unexpectedly passed the Check harness.' >&2
  exit 1
fi
cat "$temporary/starter-output"
grep -Fqx 'running 1 test' "$temporary/starter-output"
grep -Fqx 'test checks::greets ... FAILED' "$temporary/starter-output"
grep -Eq '^test result: FAILED\. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in [0-9.]+s$' "$temporary/starter-output"
printf '%s\n' 'Verified solution: checks::greets passed; the starter failed that same test as intended.'
)
```

The solution output must name the expected test and report the exact pass count with no ignored or missing tests. The expected starter failure must also be that one test failing. Compile errors, missing tests, and an unexpectedly passing starter fail the command. If `solution.rs` is edited, this command tests its edited bytes and fails if they no longer compile or pass the harness. The browser's learner Check remains a separate action that contacts Rust Playground.
