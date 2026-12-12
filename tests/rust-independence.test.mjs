import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { build } from "esbuild";

test("core and selected Rust browser module build and typecheck without local Rust", async () => {
  const rustlessEnv = { ...process.env, PATH: "" };
  for (const tool of ["cargo", "rustc"]) {
    const probe = spawnSync(tool, ["--version"], { env: rustlessEnv });
    assert.equal(probe.error?.code, "ENOENT");
  }

  const typecheck = spawnSync(
    process.execPath,
    ["node_modules/typescript/bin/tsc", "--noEmit"],
    { env: rustlessEnv, encoding: "utf8" },
  );
  assert.equal(typecheck.status, 0, typecheck.stderr || typecheck.stdout);

  const previousPath = process.env.PATH;
  process.env.PATH = "";
  try {
    const core = await build({
      entryPoints: ["src/index.ts"],
      bundle: true,
      platform: "browser",
      format: "iife",
      write: false,
      metafile: true,
    });
    const rust = await build({
      entryPoints: ["src/modules/rust/playground.ts"],
      bundle: true,
      platform: "browser",
      format: "iife",
      write: false,
      metafile: true,
    });
    const rustExample = await build({
      entryPoints: ["examples/rust-playground/main.ts"],
      bundle: true,
      platform: "browser",
      format: "iife",
      write: false,
      metafile: true,
    });
    assert.ok(
      Object.keys(core.metafile.inputs).every(
        (name) => !name.startsWith("src/modules/"),
      ),
    );
    assert.ok(
      Object.keys(rust.metafile.inputs).includes(
        "src/modules/rust/playground.ts",
      ),
    );
    assert.ok(
      Object.keys(rustExample.metafile.inputs).includes(
        "examples/rust-playground/main.ts",
      ),
    );
    assert.ok(
      Object.keys(rustExample.metafile.inputs).every(
        (name) => !name.includes("/pagecraft/") && !name.endsWith(".wasm"),
      ),
    );
    for (const result of [core, rust, rustExample]) {
      assert.ok(result.outputFiles[0].contents.length > 0);
      assert.deepEqual(
        Object.values(result.metafile.outputs).flatMap(
          (output) => output.imports,
        ),
        [],
      );
    }
  } finally {
    process.env.PATH = previousPath;
  }
});
