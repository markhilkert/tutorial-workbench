import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const selectedCourse = resolve("tests/fixtures/hosted-modules");
const mixedCourse = resolve("tests/fixtures/hosted-mixed");
const proseCourse = resolve("tests/fixtures/hosted-reader");
const pagecraftModule = pathToFileURL(
  resolve("src/modules/pagecraft/authoring.ts"),
).href;
const rustModule = pathToFileURL(resolve("src/modules/rust/authoring.ts")).href;

function tutorial(mode, course, output, registry) {
  const args = ["src/authoring/build.mjs"];
  if (mode === "validate") args.push("validate", course, registry);
  else
    args.push(
      course,
      output,
      registry,
      ...(mode === "standalone" ? ["--standalone"] : []),
    );
  return spawnSync(process.execPath, args, { encoding: "utf8" });
}

async function registryAt(directory, pagecraftNames, rustNames = []) {
  const registry = join(directory, "registry.mjs");
  const pagecraftAssets = pagecraftNames.map(
    (name) => `{
    outputName: ${JSON.stringify(name)}, source: new URL("./asset.bin", import.meta.url)
  }`,
  );
  const rustAssets = rustNames.map(
    (name) => `{
    outputName: ${JSON.stringify(name)}, source: new URL("./asset.bin", import.meta.url)
  }`,
  );
  await writeFile(
    registry,
    `import { pagecraftAuthorModule } from ${JSON.stringify(pagecraftModule)};
import { rustPlaygroundAuthorModule } from ${JSON.stringify(rustModule)};
export default [
  { ...pagecraftAuthorModule, assets: [${pagecraftAssets.join(",")}] },
  { ...rustPlaygroundAuthorModule, assets: [${rustAssets.join(",")}] },
];
`,
  );
  return registry;
}

async function outputBytes(directory) {
  const names = (await readdir(directory)).sort();
  return Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [name, await readFile(join(directory, name))]),
    ),
  );
}

test("selected generated-name alias is rejected before hosted and standalone replacement", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "tutorial-portable-reserved-"),
  );
  try {
    await writeFile(join(directory, "asset.bin"), "synthetic asset bytes");
    const registry = await registryAt(directory, ["Data-1.bin"]);
    for (const mode of ["hosted", "standalone"]) {
      const output = join(directory, mode);
      const baseline = tutorial(mode, selectedCourse, output, registry);
      assert.equal(baseline.status, 0, baseline.stderr);
      const previous = await outputBytes(output);
      await registryAt(directory, ["Reader.js"]);
      const checked = tutorial("validate", selectedCourse, output, registry);
      assert.notEqual(checked.status, 0);
      assert.match(
        checked.stderr,
        /pagecraft.*Reader\.js|Reader\.js.*pagecraft/i,
      );
      assert.match(checked.stderr, /reader\.js/);
      const rebuilt = tutorial(mode, selectedCourse, output, registry);
      assert.notEqual(rebuilt.status, 0);
      assert.match(
        rebuilt.stderr,
        /pagecraft.*Reader\.js|Reader\.js.*pagecraft/i,
      );
      assert.match(rebuilt.stderr, /reader\.js/);
      assert.deepEqual(await outputBytes(output), previous);
      await registryAt(directory, ["Data-1.bin"]);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("selected modules reject case aliases in validate and both build modes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tutorial-portable-modules-"));
  try {
    await writeFile(join(directory, "asset.bin"), "synthetic asset bytes");
    const registry = await registryAt(directory, ["Data.bin"], ["data.bin"]);
    for (const mode of ["validate", "hosted", "standalone"]) {
      const result = tutorial(
        mode,
        mixedCourse,
        join(directory, mode),
        registry,
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /duplicate browser asset.*data\.bin/i);
      assert.match(result.stderr, /Data\.bin/);
      assert.match(result.stderr, /pagecraft/);
      assert.match(result.stderr, /rust-playground/);
    }
    for (const mode of ["validate", "hosted", "standalone"]) {
      const result = tutorial(
        mode,
        proseCourse,
        join(directory, `prose-${mode}`),
        registry,
      );
      assert.equal(result.status, 0, result.stderr);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("selected browser assets reject nonportable device names and trailing dots", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tutorial-portable-names-"));
  try {
    await writeFile(join(directory, "asset.bin"), "synthetic asset bytes");
    for (const name of [
      "CON.txt",
      "aux",
      "PRN.md",
      "nul",
      "COM1.log",
      "com9",
      "LPT1",
      "lpt9.bin",
      "data.",
    ]) {
      const registry = await registryAt(directory, [name]);
      for (const mode of ["validate", "hosted", "standalone"]) {
        const result = tutorial(
          mode,
          selectedCourse,
          join(directory, mode),
          registry,
        );
        assert.notEqual(result.status, 0, `${mode} accepted ${name}`);
        assert.match(result.stderr, new RegExp(name.replace(".", "\\."), "i"));
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("distinct selected spellings and exact bytes survive hosted and standalone rebuilds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tutorial-portable-control-"));
  try {
    const assetBytes = Buffer.from([0, 255, 10, 65]);
    await writeFile(join(directory, "asset.bin"), assetBytes);
    const registry = await registryAt(
      directory,
      ["Data-1.bin"],
      ["data-2.bin"],
    );
    assert.equal(tutorial("validate", mixedCourse, null, registry).status, 0);
    for (const mode of ["hosted", "standalone"]) {
      const output = join(directory, mode);
      for (let index = 0; index < 2; index += 1) {
        const result = tutorial(mode, mixedCourse, output, registry);
        assert.equal(result.status, 0, result.stderr);
      }
      const files = await outputBytes(output);
      if (mode === "hosted") {
        assert.deepEqual(files["Data-1.bin"], assetBytes);
        assert.deepEqual(files["data-2.bin"], assetBytes);
        assert.ok(files["reader.js"].length > assetBytes.length);
      } else {
        const html = files["index.html"].toString();
        assert.match(html, /Data-1\.bin/);
        assert.match(html, /data-2\.bin/);
        assert.match(html, new RegExp(assetBytes.toString("base64")));
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
