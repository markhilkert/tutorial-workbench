# Pagecraft source snapshot

This directory contains the Pagecraft 0.1.0 database engine and browser interface
under the [MIT license](LICENSE). The source snapshot includes the files needed
to build the library. The upstream lesson examples and development server are
excluded.

Run `shasum -a 256 -c SOURCE-SHA256SUMS` here to check the included sources.

The bundled browser artifact is `src/modules/pagecraft/pagecraft.wasm` and has
SHA-256
`d608c4f8c1f9c757fa124f3c8d0efe4ee5df9304a744b617c6585cd3523c1a16`.
The recorded artifact is 108,333 bytes.

To rebuild, use Rust 1.99.1 with the `wasm32-unknown-unknown` target already
installed. This operation requires Rust; normal TypeScript and browser checks
do not. From the repository root:

```sh
repo_root=$PWD
CARGO_TARGET_DIR="$repo_root/.local/pagecraft-worker/build/cargo-target" \
RUSTFLAGS="--remap-path-prefix=$repo_root/vendor/pagecraft=/pagecraft-source -C debuginfo=0" \
cargo +1.99.1 build --locked --release --lib \
  --target wasm32-unknown-unknown \
  --manifest-path vendor/pagecraft/Cargo.toml
cp .local/pagecraft-worker/build/cargo-target/wasm32-unknown-unknown/release/pagecraft.wasm \
  src/modules/pagecraft/pagecraft.wasm
```

The build command does not install a toolchain or target. Keep its generated
Cargo output under ignored `.local/` storage.
