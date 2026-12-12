# Package and author commands

`tutorial-workbench@0.11.0` is a private local tarball. It is not published to a package registry. The first-party TypeScript framework is licensed under Apache-2.0. Third-party licenses and notices ship separately with their dependencies and assets. Course content is authored and licensed by each course author.

The package accepts course formats 1, 2, and 3. Browser backup import accepts versions 1 and 2, and export uses version 2. The package build compiles TypeScript modules to JavaScript and declarations before packing, so installed Node commands do not execute TypeScript from inside `node_modules`.

An independent course checkout can vendor the local tarball, add it as a relative file dependency, and commit its lockfile. Then `npm ci` installs the locked package without a framework checkout. The package [README](../README.md) documents this workflow and the installed-consumer examples.

## `tutorial init`

The installed `tutorial init <courseRoot> --id <courseId>` command creates a deterministic format-3 prose course with one chapter, authored Markdown, and a short README. The ID is required and uses lowercase letters, digits, and hyphens. The parent directory must exist and every existing target is refused. A later write failure reports the incomplete target for inspection and recovery.

Scaffolding does not install dependencies, use Rust, access a package registry, or execute learner code. The package must be available separately when authors run validate and build. The shipped README starts from a consumer install root with a child course. The generated README invokes that root's local binary by a relative path from the child course. Arbitrary layouts require an author-chosen CLI path.

## `tutorial validate`

The installed `tutorial validate <courseRoot> [registry.mjs]` command checks course structure, confined authored references, selected runtime options, and selected browser asset declarations. It also checks generated-name conflicts, file existence, and file types. Names such as `THIRD-PARTY-NOTICES.txt` are reserved in both validate and build.

Validation does not generate reader output, bundle browser code, or claim learner program correctness or a later successful build. A custom registry and its preparation hooks are trusted executable code. They are not sandboxed and may have side effects. Built-in modules do not need Rust tools or runtime network access for validation.

## `tutorial build`

The installed build command accepts a course root, output directory, optional trusted registry, `--standalone`, `--flash-companions`, and `--chat-service`.

```sh
./node_modules/.bin/tutorial build <courseRoot> <outputDir> [registry.mjs] [--standalone] [--chat-service] [--flash-companions]
```

Replace the path placeholders with paths relative to the current working directory. Quote paths that contain spaces. Build and validation share the selected browser asset preflight. Build then bundles the selected browser modules and atomically replaces generated output.

The default emits a hosted static reader. `--standalone` emits one movable `index.html`. Static hosted and standalone builds omit chat unless `--chat-service` is selected. That flag adds an explicit-send client for a separately configured same-origin service. It does not launch the service or supply credentials. A moved `file://` standalone page keeps predictions and disables chat. `--flash-companions` enables optional hosted companion-card delivery and cannot be combined with `--standalone`. See the [companion card guide](flash-companion-pilot.md).

The direct source-tree command remains available for framework development. See [the hosted reader guide](hosted-reader.md), [the standalone reader guide](standalone-reader.md), and [the service setup guide](private-chat-service.md) for their corresponding runtime behavior.

## Package exports and assets

The package export map separates browser, generic authoring, Rust authoring, and Pagecraft authoring entry points. A module that owns release assets declares them in `src/modules/<module>/package-assets.json`, with repository-relative `source` paths and package-relative `destination` paths. The package builder confines sources to the repository and destinations to `dist/`, and rejects collisions with each other or generated package files. Pagecraft's engine WebAssembly and required license notice use this declaration. A course build copies only assets for its selected modules.

Generated archives include `dist/RELEASE.json`, which records package version, source revision, and whether local changes were present when packed. Keep the archive's SHA-256 sidecar beside it and retain the matching release note from `CHANGELOG.md`.
