# Pagecraft output-limit fixture

`pagecraft-output-limit.wasm` is a synthetic test module with the legacy
Pagecraft exports. Its `output_len()` returns 1 MiB + 1 after a Run, and
`output_byte()` traps if called. The browser acceptance test proves the Worker
rejects the length before reading or decoding output bytes, terminates the
affected session, and settles queued work. It does not bound memory allocated
inside an engine before `output_len()` returns.

The 404-byte artifact has SHA-256
`e45374e988e48b1c9bb386367b53f7d49ddfab2d7edcd114e37435fb5ba6a8c0`.
To rebuild it, use Rust 1.99.1 with the `wasm32-unknown-unknown` target
already installed. From the repository root:

```sh
rustc +1.99.1 --edition=2024 --target wasm32-unknown-unknown \
  --crate-type cdylib -C opt-level=z -C panic=abort -C debuginfo=0 \
  -C strip=symbols -C link-arg=--export-memory \
  --remap-path-prefix=tests/fixtures=/synthetic \
  -o tests/fixtures/pagecraft-output-limit.wasm \
  tests/fixtures/pagecraft-output-limit.rs
shasum -a 256 tests/fixtures/pagecraft-output-limit.wasm
```

Ordinary tests use the committed fixture and require no Rust toolchain.
