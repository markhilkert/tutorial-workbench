# Pagecraft SQL Worker example

The Pagecraft module runs the bundled SQL engine in a browser Worker. It is
separate from the language-neutral workbench and from the Rust runtime. The
two-block example (`examples/pagecraft/main.ts` in the framework checkout) seeds course session `lab`
with `(7, 'Ada')`: a row inserted in one editor is visible in the other.
Run displays real rows and a one-page-at-a-time view of the engine's actual
page bytes and lower, upper, and slot metadata. Successful queries show the
`Heap pages` query-work counter separately from the inspector's
`Database pages available to inspect` count; an empty row result or ordinary
SQL error may still include stored pages without implying a page scan. This
view validates physical page byte values and layout boundaries before display;
it does not verify that every row payload decodes or that an exercise passes.

## Build and open the example

Use the Node and npm versions pinned by this repository and install its locked
project dependencies. Build into ignored local storage:

```sh
npm ci
node examples/pagecraft/build.mjs .local/pagecraft-example
```

The output directory contains `index.html`, `pagecraft-example.js`, and
`THIRD-PARTY-NOTICES.txt`. Keep all three files together when moving the
example. The JavaScript bundle embeds the digest-checked Pagecraft Wasm bytes;
the page needs no source-tree URL, external request, local Rust toolchain, or
main-thread Wasm execution. Open `index.html` directly as a `file:` page, or
serve that output directory with any static HTTP server. For example:

```sh
python3 -m http.server 8000 --directory .local/pagecraft-example
```

Then open `http://127.0.0.1:8000/index.html`. The example's browser storage
saves editor drafts when available. SQL database state lives only in the
Worker and is never saved or replayed as progress.

For controlled navigation, await each workbench's `prepareDeparture()` before
disposing it or closing the draft store. The example's `pagehide` cleanup cannot
await a final browser write and provides no preservation guarantee.

## Mount SQL blocks

Create one `PagecraftCourse` per course page and attach each block with an
explicit `sessionId`, `lifetime`, seed, and engine source. Use the same ID,
seed, lifetime, and engine digest to share state. The example entry (`examples/pagecraft/main.ts` in the framework checkout)
shows how to embed the engine bytes and pass them to each attachment; the
module API (`src/modules/pagecraft/index.ts` in the framework checkout) also accepts a custom
`PagecraftEngineSource` with a declared SHA-256 digest and `loadBytes()`.
The digest is checked against the bytes before the Worker starts. The default
engine URL is `/pagecraft.wasm` for applications that serve a separate asset;
the portable example supplies embedded bytes on every attachment and does not
request that URL.

Pass each block's `runtime` to `mountWorkbench` and mount
`mountPagecraftResultView` beside it. Dispose each workbench, result view, and
block when its element is removed; dispose the course when the page ends. A
course-lifetime session survives one block's disposal while another block
still uses it. A block-lifetime session ends after its final block is
released. A new attachment with conflicting seed, lifetime, or engine digest
rejects before execution and leaves the live session unchanged. Seed IDs
must be unique unsigned 32-bit integers; names are limited to 120 UTF-8 bytes.
Each `subscribe()` call has its own unsubscribe handle, even when two blocks
use the same callback function. A disposed block receives no later session
notification, and its retained runtime cancel hook is inert. An active block's
Stop still terminates the shared session.

Stop affects the shared session: it terminates the Worker, settles active and
queued commands, and tells every subscriber the database state is lost. A
timeout, trap, malformed Worker reply, or over-limit output also requires
Reset. Reset starts a new Worker from the lesson seed; it does not restore
unsaved SQL changes. A failed replacement candidate leaves the active
session usable. A successful replacement uses a fresh seeded database,
discloses the discarded state, and changes the engine digest required for
new attachments.

SQL input is limited to 64 KiB of UTF-8 and Worker output to 1 MiB. Input
rejected before execution and ordinary SQL errors leave the session usable.
Returned rows must stay within the same unsigned ID and UTF-8 name limits as
seed rows; malformed active output loses the session, while malformed
candidate output leaves the active database intact.
Each dequeued engine operation has a five-second bound covering engine-byte
loading, initialization, execution, and decoding; queue wait is additional.
Candidate replacement has a five-second bound from submission. The output
check runs after the engine returns `output_len()` and does not cap memory
allocated inside Wasm before that point. This module does not provide a
hard memory sandbox for arbitrary engines.

The vendored source and rebuild recipe in the framework checkout (`vendor/pagecraft/README.md`) pin
the engine artifact. Rebuilding it is a separate module-specific operation;
building or reading the example does not invoke Rust.
