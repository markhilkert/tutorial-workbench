import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

test("shared workbench entry bundles for a browser without runtime or service modules", async () => {
  const result = await build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    platform: "browser",
    write: false,
    metafile: true,
  });
  const sharedInputs = Object.keys(result.metafile.inputs).filter((path) =>
    path.startsWith("src/"),
  );
  assert.ok(sharedInputs.includes("src/index.ts"));
  assert.ok(
    sharedInputs.every(
      (path) =>
        path === "src/index.ts" ||
        path.startsWith("src/progress/") ||
        path.startsWith("src/workbench/"),
    ),
    `Unexpected shared entry imports: ${sharedInputs.join(", ")}`,
  );
  assert.deepEqual(
    Object.values(result.metafile.outputs).flatMap((output) => output.imports),
    [],
  );
});
