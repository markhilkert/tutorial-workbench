import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const selectedCourse = resolve("tests/fixtures/hosted-modules");
const proseCourse = resolve("tests/fixtures/hosted-reader");
const pagecraftAuthoring = pathToFileURL(
  resolve("src/modules/pagecraft/authoring.ts"),
).href;

function validate(course, registry) {
  return spawnSync(
    process.execPath,
    ["src/authoring/build.mjs", "validate", course, registry],
    { encoding: "utf8" },
  );
}

async function registryAt(directory, asset) {
  const registry = join(directory, "registry.mjs");
  await writeFile(
    registry,
    `import { pagecraftAuthorModule } from ${JSON.stringify(pagecraftAuthoring)};
export default [{ ...pagecraftAuthorModule, assets: [${asset}] }];
`,
  );
  return registry;
}

test("validate checks selected asset files and skips unused module assets", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-validate-assets-"));
  try {
    const missing = await registryAt(
      temporary,
      '{ outputName: "missing.bin", source: new URL("./missing.bin", import.meta.url) }',
    );
    const selected = validate(selectedCourse, missing);
    assert.notEqual(selected.status, 0);
    assert.match(
      selected.stderr,
      /pagecraft.*missing\.bin|missing\.bin.*pagecraft/i,
    );

    const unused = validate(proseCourse, missing);
    assert.equal(unused.status, 0, unused.stderr || unused.stdout);

    await mkdir(join(temporary, "directory"));
    const directory = await registryAt(
      temporary,
      '{ outputName: "directory.bin", source: new URL("./directory", import.meta.url) }',
    );
    const nonFile = validate(selectedCourse, directory);
    assert.notEqual(nonFile.status, 0);
    assert.match(
      nonFile.stderr,
      /pagecraft.*directory\.bin|directory\.bin.*pagecraft/i,
    );

    const remote = await registryAt(
      temporary,
      '{ outputName: "remote.bin", source: new URL("https://example.invalid/asset.bin") }',
    );
    const nonFileUrl = validate(selectedCourse, remote);
    assert.notEqual(nonFileUrl.status, 0);
    assert.match(
      nonFileUrl.stderr,
      /pagecraft.*remote\.bin|remote\.bin.*pagecraft/i,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("validate and build reserve framework output names for selected assets", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-validate-name-"));
  try {
    await writeFile(join(temporary, "asset.bin"), "synthetic asset");
    for (const outputName of ["THIRD-PARTY-NOTICES.txt", "licenses.json"]) {
      const registry = await registryAt(
        temporary,
        `{ outputName: ${JSON.stringify(outputName)}, source: new URL("./asset.bin", import.meta.url) }`,
      );
      const checked = validate(selectedCourse, registry);
      assert.notEqual(checked.status, 0);
      assert.match(checked.stderr, new RegExp(outputName.replace(".", "\\.")));

      const output = join(temporary, `output-${outputName}`);
      const built = spawnSync(
        process.execPath,
        ["src/authoring/build.mjs", selectedCourse, output, registry],
        { encoding: "utf8" },
      );
      assert.notEqual(built.status, 0);
      assert.match(built.stderr, new RegExp(outputName.replace(".", "\\.")));
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("validate detects selected duplicate names but does not bundle browser code", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-validate-bundle-"));
  try {
    await writeFile(join(temporary, "asset.bin"), "synthetic asset");
    const registry = join(temporary, "registry.mjs");
    await writeFile(
      registry,
      `import { pagecraftAuthorModule } from ${JSON.stringify(pagecraftAuthoring)};
export default [{ ...pagecraftAuthorModule, browserEntry: new URL("./missing-browser.js", import.meta.url), assets: [
  { outputName: "same.bin", source: new URL("./asset.bin", import.meta.url) },
  { outputName: "same.bin", source: new URL("./asset.bin", import.meta.url) },
] }];
`,
    );
    const duplicate = validate(selectedCourse, registry);
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /duplicate browser asset.*same\.bin/i);

    await writeFile(
      registry,
      `import { pagecraftAuthorModule } from ${JSON.stringify(pagecraftAuthoring)};
export default [{ ...pagecraftAuthorModule, browserEntry: new URL("./missing-browser.js", import.meta.url), assets: [
  { outputName: "one.bin", source: new URL("./asset.bin", import.meta.url) },
] }];
`,
    );
    const noBundle = validate(selectedCourse, registry);
    assert.equal(noBundle.status, 0, noBundle.stderr || noBundle.stdout);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
