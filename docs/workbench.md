# Workbench integration

The repository provides an embeddable browser workbench and browser draft store, a manifest-driven hosted and standalone reader, a course builder, and separate [Rust Playground](rust-playground.md) and [Pagecraft Worker](pagecraft-worker.md) runtime modules. The runtime interface and authoring format remain provisional.

## Mount a block

The package entry point exports `openBrowserStore`, `mountWorkbench`, `BrowserStore`, and the main workbench runtime and option types. A host opens a store and mounts each block into its own element. Call the returned `dispose()` method when removing the block:

```ts
const store = await openBrowserStore({ databaseName: "tutorial-workbench" });
const mounted = await mountWorkbench({
  element,
  courseId,
  courseRevision,
  blockId,
  exerciseRevision,
  checkRevision,
  initialSource,
  runtime,
  store,
});
```

Set `checkRevision` only when `runtime.check` is present; omit it for a Run/Format-only runtime. A Check operation carries its own configuration identity as `runtime.check.executionKey` and accepts requests through `runtime.check.execute`.

For controlled navigation, await `prepareDeparture()` for every mounted block in the chapter. `saved` confirms its current source and accepted Check disposition as the stored primary; `recoverable` confirms it as a retained alternative. On `unavailable`, keep the whole chapter mounted so the learner can continue editing or export a recovery backup, unless the learner explicitly chooses to discard. Each result includes `isCurrent()`: after the calls settle, check every receipt and synchronously dispose every mount in the same turn. If a receipt became stale while another editor was waiting, prepare that editor again and repeat the aggregate check before disposing anything. A later edit or accepted Check also needs a new confirmation:

```ts
let receipts = await Promise.all(
  mounts.map((mount) => mount.prepareDeparture()),
);
while (!receipts.some((receipt) => receipt.status === "unavailable")) {
  const stale = receipts.flatMap((receipt, index) =>
    receipt.isCurrent() ? [] : [index],
  );
  if (stale.length === 0) {
    for (const mount of mounts) mount.dispose();
    showNextBlock();
    break;
  }
  const refreshed = await Promise.all(
    stale.map((index) => mounts[index].prepareDeparture()),
  );
  stale.forEach((index, position) => {
    receipts[index] = refreshed[position];
  });
}
if (receipts.some((receipt) => receipt.status === "unavailable")) {
  showPreservationChoice();
}
```

`mounts`, `showPreservationChoice`, and `showNextBlock` are host values/functions. Close the store only after preparing and disposing every mount that uses it. `dispose()` remains synchronous and preserves pending work only on a best-effort basis. A browser `pagehide` handler cannot await a final write; do not treat page termination as confirmed preservation.

`courseId` and `blockId` identify a stored record. Course and exercise revisions are metadata and evidence bindings, not parts of the storage key. If IndexedDB cannot open, the host can pass `store: null` and a `storageError`. Editing remains available and the workbench reports that saving is unavailable. A later write failure has the same visible save status.

The runtime supplies a `languageId` and whichever `run`, `check`, and `format` operations it offers. Operation presence determines which controls appear. A Check request contains the source and exercise/check revisions; the runtime uses its own execution key when producing evidence. Run never completes an exercise. A successful Check counts as current verification only when explicit evidence matches the submitted source and current exercise, check, and execution bindings. Output is rendered as text.

CodeMirror is the default editor. The host may inject an enhanced editor; if initialization fails, a labeled textarea supports editing and Run. Stop cancels local waiting and suppresses late UI and progress updates. A runtime may supply the optional `cancel()` hook for its own execution lifecycle: an active Pagecraft block terminates its shared Worker session and reports state loss, while Rust Playground cannot promise termination of a remote service request. Calling a retained Pagecraft runtime's cancel hook after that block is disposed is inert.

An enhanced editor's `replaceSource` must update `getSource()` synchronously. For a programmatic replacement, it may call `onSourceChange` synchronously or omit the callback; the workbench reconciles an omitted synchronous notification. A delayed callback for that replacement is unsupported. Learner edits and source-changing Format results use the normal source-change path and invalidate current verification.

## Drafts and conflicts

`openBrowserStore` returns a `BrowserStore` with `loadDraft`, `saveDraft`, `stageDraftAlternative`, `resolveDraft`, course backup methods, and `close`.

- `loadDraft(courseId, blockId)` returns the record or `null`.
- `saveDraft` uses `expectedRevision`. A matching revision saves at the next revision. A stale save reports a conflict and retains the competing source as an alternative.
- `stageDraftAlternative` atomically retains a candidate as an alternative without choosing or replacing a primary. Its `baseRevision` records the editor's starting revision as alternative provenance; it does not gate the write.
- `resolveDraft` promotes a selected alternative and retains the displaced primary. A stale or invalid choice does not replace the record.

A loaded primary with retained alternatives remains editable through compare-and-save; the workbench offers those versions for recovery. A conflict-only record (`source: null`, revision `0`) requires an explicit choice. An active stale-save conflict pauses this mount's writes until the learner chooses a version. Edits made while a choice is pending remain in the editor and can be exported without silently replacing the newly selected stored version.

Verification is optional on both primary and retained versions. Each evidence object is bound to its own source and exercise revision and must contain JSON-compatible data. The workbench also checks the current check revision and execution key before displaying a pass. Older course evidence remains historical until a compatible current Check succeeds. Omitting verification on save carries it forward only when source, exercise revision, and course revision still match; explicit `null` clears it.

## Backups

The workbench's **Export backup** control reads a full course backup from the store and overlays unsaved editor work and current evidence while preserving stored records, alternatives, unknown block IDs, and guidance reveals. A no-edit export retains a stored older draft's actual course revision and historical evidence. If storage is unavailable or full export fails, the control offers visibly labeled **current-draft recovery** with the current source, already-known versions, and guidance revealed anywhere in the current reader session. That limited file may omit drafts from other blocks. Backup creation errors are shown if even the limited file cannot be serialized.

The built hosted and standalone readers offer a course-level **Import course backup** file control. Select a version 1 or 2 JSON backup, review the affected IDs, draft effects and guidance reveal merge, then choose **Apply backup** or **Cancel import**. Version 1 imports leave existing guidance reveals unchanged; version 2 imports merge reveal sets with local progress. Current distinct drafts remain recoverable; unknown IDs and historical guidance reveals remain exportable. A stale preview requires a fresh review and another Apply. If the import was saved but the view cannot refresh, reload the reader before editing further. This imports browser drafts, compatible evidence and reveals, not the SQL session's temporary database state.

The store also offers explicit preview then apply for an embedding host's own import flow:

```ts
const raw = await store.exportCourseBackup(courseId, courseRevision);
const preview = await store.previewCourseImport(raw, {
  courseId,
  courseRevision,
  knownBlockIds,
});

if (preview.status === "ready" && (await confirmImport(preview))) {
  const result = await store.applyCourseImport(preview);
  if (result.status === "stale-preview") {
    showMessage("Saved work changed. Preview again before importing.");
  }
}
```

`confirmImport` and `showMessage` are host-provided UI functions, not framework APIs. Show the preview and obtain the learner's explicit choice before applying it. Preview is read-only: `existingIds` lists incoming IDs that already have a local record, while `additions` lists incoming IDs without one and `unknownIds` lists IDs absent from the host course. Each `incoming` summary states whether a primary source exists and how many alternatives the backup contains. Rejections distinguish malformed, newer-schema, wrong-course, wrong-revision, and oversized files. Apply accepts a preview created by the same store instance, rechecks affected records, and applies them in one transaction. `stale-preview` means no imported record was written; preview again before asking the learner to apply. An unrelated value returns `invalid-preview`. `mountWorkbench` has no import control; the host provides that UI.

Backup export uses version 2 JSON capped at 8 MiB, with drafts and viewed guidance together. Import accepts version 1 and 2; version 1 leaves local reveals intact, while version 2 merges them without clearing concurrent or historical views. The envelope names the target course and revision. Each draft retains its actual course revision, including older releases. Alternatives, their source-bound evidence, conflict-only records, and unknown block IDs remain portable. Import requires the envelope course and revision to match the requested target. It does not invent a primary source, make old evidence current, or perform cross-release migration.

## Current limits

- The built-in modules run Rust and SQL. Other runtimes can implement the provisional module interface.
- Browser storage is local to each origin and browser profile.
- Desktop browser automation does not establish actual tablet keyboard, touch, or layout behavior. Tablet validation remains pending.
