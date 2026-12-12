# Tutorial Workbench

Tutorial Workbench is a language-neutral TypeScript framework for authoring and building interactive browser tutorials. Its reader, authoring tools, progress storage, and package builder are independent of optional language modules. Rust Playground and Pagecraft are optional modules. Browser progress is local to the reader's origin, and a standalone build can be opened offline.

The `tutorial-workbench@0.11.0` package is marked private and is distributed as a local tarball. The framework software is licensed under [Apache-2.0](LICENSE). Course authors choose the terms for their own lessons. Third-party notices are included for redistributed dependencies and assets.

## Start from a fresh checkout

Use Node.js 26.5.0 and npm 11.17.0. From the repository root, build a lesson you can open as a local file.

```sh
npm ci
npm run package:build
node dist/bin/tutorial.mjs build examples/first-course .local/first-course examples/first-course/registry.mjs --standalone
```

Open `.local/first-course/index.html`. Predict which row a query will return, run it, then change the filter. This exercise runs offline. To change the lesson, edit `examples/first-course/` and repeat the last command.

## Run the tests

```sh
npx playwright install chromium
npm test
```

This checks TypeScript, runs the unit tests and exercises the browser in Chromium. For the full browser matrix, install all three browsers and run the full suite.

```sh
npx playwright install chromium firefox webkit
npm run test:full
```

Playwright uses its standard browser cache by default. If you set `PLAYWRIGHT_BROWSERS_PATH`, use the same value when installing browsers and running either gate. Two optional tests run against a local MiniFlash checkout when you set `FLASH_ME_COMPANION_TEST_CHECKOUT` to its directory. Set `FLASH_ME_COMPANION_TEST_NODE` to the Node executable that checkout requires if it differs from yours. The tests start a disposable service with temporary study data.

## Pack a local release

From the framework checkout, build and pack the package locally.

```sh
mkdir -p vendor
npm pack --pack-destination vendor
shasum -a 256 vendor/tutorial-workbench-0.11.0.tgz > vendor/tutorial-workbench-0.11.0.tgz.sha256
```

Copy the tarball into a course repository and add it as a relative file dependency. Commit the resulting lockfile with the course.

```sh
npm install --save-exact file:vendor/tutorial-workbench-0.11.0.tgz
npm ci
```

`npm pack` builds the TypeScript modules and declaration files before creating the archive. The package is not published to a registry. `dist/RELEASE.json` identifies the source revision and whether the checkout had local changes when it was packed. Keep the SHA-256 sidecar beside the tarball.

## Start a course

After installing a local tarball, run commands from the course install root, the directory containing `node_modules`. Create a child course with an explicit stable ID.

```sh
./node_modules/.bin/tutorial init my-course --id my-course
```

The target must not already exist. The command creates `course.json`, `welcome.md`, and a short `README.md`. It does not install dependencies, access a registry, use Rust, or execute lesson code. The generated course README contains the validate and build commands for its layout.

## Build an interactive course

Copy the shipped examples from a fresh install root. The first course demonstrates an editable prediction followed by an offline query that reveals its answer. The complete interactive course demonstrates prose, a Rust Run example, a Check-only exercise with guidance, a Pagecraft lab, and a downloadable checkpoint.

```sh
cp -R ./node_modules/tutorial-workbench/examples/first-course ./first-course
./node_modules/.bin/tutorial validate ./first-course ./first-course/registry.mjs
./node_modules/.bin/tutorial build ./first-course ./first-course-hosted ./first-course/registry.mjs
./node_modules/.bin/tutorial build ./first-course ./first-course-standalone ./first-course/registry.mjs --standalone
cp -R ./node_modules/tutorial-workbench/examples/interactive-course ./interactive-course
./node_modules/.bin/tutorial validate ./interactive-course ./interactive-course/registry.mjs
./node_modules/.bin/tutorial build ./interactive-course ./interactive-hosted ./interactive-course/registry.mjs
./node_modules/.bin/tutorial build ./interactive-course ./interactive-standalone ./interactive-course/registry.mjs --standalone
```

Open `first-course-standalone/index.html` or `interactive-standalone/index.html` in a browser. The first course uses only the bundled Pagecraft module. The interactive course includes Rust examples, but building it does not require a local Rust toolchain. Rust Playground is contacted only when a learner chooses Run, Check, or Format. The Pagecraft query runs in a bundled browser Worker.

The [interactive authoring guide](docs/interactive-authoring.md) explains the examples, stable IDs, runtime boundaries, and an optional local Rust verifier.

## Validate and build

The installed CLI accepts a course root and an optional trusted module registry.

```sh
./node_modules/.bin/tutorial validate <courseRoot> [registry.mjs]
./node_modules/.bin/tutorial build <courseRoot> <outputDir> [registry.mjs] [--standalone] [--chat-service] [--flash-companions]
```

These lines show placeholders and optional arguments. Replace placeholders with paths relative to the current working directory. Quote paths that contain spaces.

Validation checks the course manifest, referenced files, selected runtime options, selected browser assets, generated-name conflicts, and asset file types. It does not create reader output or establish that learner code passes. A supplied registry is trusted build-time code. Its imports and preparation hooks run normally and can have side effects. Built-in modules do not need Rust tools or runtime network access during validation.

The default build creates a hosted static reader. `--standalone` creates a movable `index.html`. Both keep predictions and browser progress local and omit lesson chat by default. `--chat-service` adds an explicit-send client for a separately configured same-origin service. `--flash-companions` adds the optional hosted companion-card delivery metadata and cannot be combined with `--standalone`. The [companion card guide](docs/flash-companion-pilot.md) describes the delivery contract.

## Framework boundaries

The core reader, authoring APIs, progress model, and generic package builder are TypeScript. They do not depend on Rust or Pagecraft. A course selects only the modules it uses. The package provides separate exports for the browser workbench, generic authoring, Rust authoring and browser runtime, and Pagecraft authoring and browser runtime.

Course formats 1, 2, and 3 are supported. Browser backup import accepts versions 1 and 2, and exports use version 2. Prediction blocks use format 3 and can link a learner's draft to a later module activity. The bundled browser store keeps progress with the course origin. Hosting a static reader does not enable a progress service. A standalone reader remains usable from a local file.

The [package guide](docs/package-cli.md) documents the command and package contracts. The [hosted reader](docs/hosted-reader.md), [standalone reader](docs/standalone-reader.md), [workbench](docs/workbench.md), [Rust Playground](docs/rust-playground.md), [Pagecraft Worker](docs/pagecraft-worker.md), and [chat service](docs/private-chat-service.md) guides cover optional integrations.

## Package exports

- `tutorial-workbench` exposes the browser workbench and browser progress store.
- `tutorial-workbench/authoring` exposes generic course validation, built-course types, and authoring module contracts.
- `tutorial-workbench/modules/rust` exposes the optional Rust Playground authoring module.
- `tutorial-workbench/modules/rust/browser` exposes the Rust browser runtime factory.
- `tutorial-workbench/modules/pagecraft` exposes the optional Pagecraft authoring module and its packaged WebAssembly engine and license notice.
- `tutorial-workbench/modules/pagecraft/browser` exposes the Pagecraft browser runtime factory.

Only register modules used by the course. Each module's own toolchain is required only for operations that use it.
