# Hosted reader author guide

The installed CLI and source-tree command build version 1, 2 and 3 `course.json` files into an HTTP static tutorial. Version 2 adds optional authored exercise guidance; version 3 adds checkpoint downloads; earlier courses remain supported. The guided exercise fixture (`tests/fixtures/guidance-course/course.json` in the framework checkout) shows two Markdown hints and a solution source file with its Markdown explanation. Guidance is revealed explicitly in the reader and does not edit or verify code. Guidance Markdown images appear as escaped alt text in a safe link, with “Open image” for empty alt; the reader does not fetch an image until the learner separately follows its link. Ordinary prose images keep their existing behavior. The synthetic mixed fixture (`tests/fixtures/hosted-mixed/course.json` in the framework checkout) has prose, a checkable Rust exercise and two SQL labs. Its registry (`tests/fixtures/hosted-mixed/registry.mjs` in the framework checkout) explicitly selects the trusted Rust Playground and Pagecraft modules. A separate SQL-only fixture (`tests/fixtures/hosted-modules/course.json` in the framework checkout) includes a Run-only editable example and builds without Rust.

Use the pinned Node/npm versions and locked project dependencies. From the repository root:

```sh
npm ci --cache .local/npm-cache
node src/authoring/build.mjs tests/fixtures/hosted-mixed .local/hosted-mixed tests/fixtures/hosted-mixed/registry.mjs
python3 -m http.server 8000 --bind 127.0.0.1 --directory .local/hosted-mixed
```

Open `http://127.0.0.1:8000/index.html#basics/even-sum`. The output has relative static assets and does not need this checkout at serving time. An independent course checkout can invoke the installed package with `./node_modules/.bin/tutorial build <courseRoot> <outputDir> [registry.mjs]`; the package README documents its relative tarball dependency. [Single-file output](standalone-reader.md) is an explicit alternative.

The default hosted reader keeps prediction drafts in browser progress and makes no chat requests. For a private HTTPS host with the separately running [lesson chat service](private-chat-service.md), append `--chat-service` after the optional registry path. The flag adds a same-origin, explicit-send client only; it does not run the service or supply credentials. Course → Settings holds the origin-wide learner switch.

In `course.json`, chapter and block IDs give stable `#chapter/block` links. Prose blocks name Markdown files. Example, exercise and lab blocks need a display `title`, an initial source file and a language/runtime; titles can change without changing links or saved drafts. Module-specific `runtimeOptions` are validated by the registered module. A block with `checkRevision` also needs `exerciseRevision` and a module that supports Check. The Rust exercise's `harnessFile` names another course file and `expectedTests` names the checks; a Run-only Rust example needs neither. The builder confines these references to the course root, resolves them into the built course, and refuses invalid content before replacing an existing generated artifact. Trusted registry code is author configuration, so select only local modules you intend to execute during the build.

The SQL labs share `sessionId: "lab"` with `lifetime: "course"`: changes remain while moving between chapters in the open page. Reloading restarts the database from its seed. Edited SQL source and other editor drafts are saved separately in browser progress and restore on reload; Run does not verify an exercise. Rust Check sends source to Rust Playground only when selected, and verification applies to the matching source and validated harness/options.

Navigation waits for every editor in the current chapter to confirm that its latest draft is saved or recoverable. If browser storage fails, the chapter stays mounted and offers staying to edit, exporting scope-labelled recovery data or explicitly leaving without saving. Direct hash navigation follows the same choice and returns the URL to the displayed chapter when departure is blocked. Browser progress is local to that browser; no hosted synchronization or offline launch is implied. Required dependency notices are included in selected-module output and open through **Licenses** in the Course menu or lesson footer.

Open **Course** → **Back up course** to download saved course work. If storage cannot supply a full export, the reader labels a recovery download with its limited scope. To restore a downloaded backup, open **Course** → **Restore a course backup** → **Import course backup**, select its version 1 or 2 JSON file, review the affected block IDs and merge effects, then choose **Apply backup**. **Cancel import** leaves current work in place. The reader rejects invalid, mismatched and oversized files, and asks for a fresh confirmation if saved work changed after preview. Existing distinct drafts remain available as alternatives, including conflict-only choices; unknown block IDs and historical guidance reveals remain in later exports. Version 2 backups include guidance reveals; importing version 1 leaves local reveals unchanged. A saved import that cannot refresh the chapter offers **Reload reader**. Backup restore does not run code or reset the temporary SQL database.

Keep `licenses.json` and the bundled dependency notices alongside the hosted reader. Authors set the terms for their lesson material.

## Checkpoint downloads

Course format 3 adds a language-neutral checkpoint block that references one existing local file:

```json
{
  "id": "row-codec",
  "kind": "checkpoint",
  "title": "Download row codec",
  "instructions": "checkpoint.md",
  "file": "row-codec.zip"
}
```

The reader shows the label, rendered Markdown instructions, basename and byte size. The learner chooses **Download** to save the original bytes; the framework does not create or unpack the file or mark it complete. The file stays within the course root during authoring. The suggested filename must be portable, with no path, control characters, trailing Windows-unsafe punctuation or reserved device name. All checkpoint blocks together may contain at most 16 MiB of decoded bytes, counting repeated references separately. A checkpoint-only course needs no runtime module or Rust toolchain.
