import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cp,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const fixture = resolve("tests/fixtures/hosted-modules");
function build(courseRoot, outputDirectory, standalone = false) {
  return spawnSync(
    process.execPath,
    [
      "src/authoring/build.mjs",
      courseRoot,
      outputDirectory,
      join(fixture, "registry.mjs"),
      ...(standalone ? ["--standalone"] : []),
    ],
    { encoding: "utf8", env: { ...process.env, PATH: tmpdir() } },
  );
}

async function artifactBytes(directory) {
  const entries = (await readdir(directory)).sort();
  return Promise.all(
    entries.map(async (entry) => [
      entry,
      await readFile(join(directory, entry)),
    ]),
  );
}

function readBoot(html) {
  const match = html.match(
    /<script id="reader-boot" type="application\/json">([\s\S]*?)<\/script>/,
  );
  assert.ok(match, "standalone HTML should contain its JSON boot payload");
  return JSON.parse(match[1]);
}

test("standalone build embeds the validated course and selected module bytes in one movable HTML file", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "standalone-assets-"));
  try {
    const courseRoot = join(temporary, "course");
    const output = join(temporary, "output");
    await cp(fixture, courseRoot, { recursive: true });
    const source =
      "SELECT '</script><script>window.readerUnsafe = true</script>'";
    await writeFile(join(courseRoot, "example.sql"), source);

    const result = build(courseRoot, output, true);
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const entries = (await readdir(output)).sort();
    assert.deepEqual(entries, [
      ".tutorial-workbench-generated.json",
      "index.html",
    ]);
    const html = await readFile(join(output, "index.html"), "utf8");
    assert.doesNotMatch(
      html,
      /sourceMappingURL|reader\.css|reader\.js|course\.json/,
    );
    assert.doesNotMatch(html, /<\/script><script>window\.readerUnsafe/);
    assert.match(html, /Pagecraft contributors/);
    assert.match(html, /MIT License/);
    assert.match(html, /Package: @codemirror\//);
    assert.doesNotMatch(html, /play\.rust-lang\.org|Rust Playground/);

    const boot = readBoot(html);
    assert.equal(boot.course.chapters[0].blocks[1].source, source);
    const encodedWasm = boot.assets.pagecraft["pagecraft.wasm"];
    assert.match(encodedWasm, /^[A-Za-z0-9+/]+=*$/);
    assert.deepEqual(
      Buffer.from(encodedWasm, "base64"),
      await readFile(resolve("src/modules/pagecraft/pagecraft.wasm")),
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("prose-only standalone output excludes unselected Pagecraft and Rust payload", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "standalone-prose-"));
  try {
    const output = join(temporary, "output");
    const result = build(resolve("tests/fixtures/hosted-reader"), output, true);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const html = await readFile(join(output, "index.html"), "utf8");
    assert.doesNotMatch(
      html,
      /Pagecraft contributors|pagecraft\.wasm|play\.rust-lang\.org/,
    );
    assert.deepEqual((await readdir(output)).sort(), [
      ".tutorial-workbench-generated.json",
      "index.html",
    ]);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("hosted and standalone builds switch atomically and preserve generated output on invalid content", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "standalone-switch-"));
  try {
    const courseRoot = join(temporary, "course");
    const output = join(temporary, "output");
    await cp(fixture, courseRoot, { recursive: true });

    const hosted = build(courseRoot, output);
    assert.equal(hosted.status, 0, hosted.stderr || hosted.stdout);
    assert.ok((await readdir(output)).includes("course.json"));
    const markerPath = join(output, ".tutorial-workbench-generated.json");
    const currentMarker = JSON.parse(await readFile(markerPath, "utf8"));
    await writeFile(
      markerPath,
      JSON.stringify({ formatVersion: 1, files: currentMarker.files }),
    );

    const standalone = build(courseRoot, output, true);
    assert.equal(standalone.status, 0, standalone.stderr || standalone.stdout);
    assert.deepEqual((await readdir(output)).sort(), [
      ".tutorial-workbench-generated.json",
      "index.html",
    ]);
    const standaloneBeforeFailure = await artifactBytes(output);

    const manifestPath = join(courseRoot, "course.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.chapters[0].blocks[1].runtime = "missing-runtime";
    await writeFile(manifestPath, JSON.stringify(manifest));
    const failed = build(courseRoot, output, true);
    assert.notEqual(failed.status, 0);
    assert.deepEqual(await artifactBytes(output), standaloneBeforeFailure);

    await writeFile(
      manifestPath,
      JSON.stringify(
        JSON.parse(await readFile(join(fixture, "course.json"), "utf8")),
      ),
    );
    const badRegistry = join(temporary, "missing-asset-registry.mjs");
    const pagecraftAuthoringUrl = pathToFileURL(
      resolve("src/modules/pagecraft/authoring.ts"),
    ).href;
    await writeFile(
      badRegistry,
      `import { pagecraftAuthorModule } from ${JSON.stringify(pagecraftAuthoringUrl)};\nexport default [{ ...pagecraftAuthorModule, assets: [{ outputName: "pagecraft.wasm", source: new URL("./missing.wasm", import.meta.url) }] }];\n`,
    );
    const missingAsset = spawnSync(
      process.execPath,
      [
        "src/authoring/build.mjs",
        courseRoot,
        output,
        badRegistry,
        "--standalone",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(missingAsset.status, 0);
    assert.deepEqual(await artifactBytes(output), standaloneBeforeFailure);

    await writeFile(join(output, "keep.txt"), "unrelated author file");
    assert.notEqual(build(courseRoot, output, true).status, 0);
    assert.equal(
      await readFile(join(output, "keep.txt"), "utf8"),
      "unrelated author file",
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
