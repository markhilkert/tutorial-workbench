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
import test from "node:test";
import { pathToFileURL } from "node:url";
import { validateBuiltCourse } from "../src/authoring/manifest.ts";

const fixture = resolve("tests/fixtures/hosted-modules");
const registry = join(fixture, "registry.mjs");

function build(courseRoot, outputDirectory, path, selectedRegistry = registry) {
  return spawnSync(
    process.execPath,
    ["src/authoring/build.mjs", courseRoot, outputDirectory, selectedRegistry],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: path },
    },
  );
}

async function artifactBytes(directory) {
  const names = (await readdir(directory)).sort();
  return Promise.all(
    names.map(async (name) => [name, await readFile(join(directory, name))]),
  );
}

test("a SQL-only authored course builds without Rust and includes only selected modules", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hosted-sql-only-"));
  try {
    const output = join(temporary, "output");
    const result = build(fixture, output, temporary);
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const files = await artifactBytes(output);
    const fileNames = files.map(([name]) => name);
    assert.ok(fileNames.includes("pagecraft.wasm"));
    assert.ok(fileNames.includes("pagecraft-LICENSE.txt"));
    assert.ok(fileNames.includes("THIRD-PARTY-NOTICES.txt"));
    assert.match(
      files
        .find(([name]) => name === "pagecraft-LICENSE.txt")[1]
        .toString("utf8"),
      /MIT License/,
    );
    assert.match(
      files
        .find(([name]) => name === "THIRD-PARTY-NOTICES.txt")[1]
        .toString("utf8"),
      /Package: @codemirror\//,
    );
    const course = JSON.parse(
      await readFile(join(output, "course.json"), "utf8"),
    );
    const example = course.chapters[0].blocks[1];
    assert.equal(example.id, "sql-example");
    assert.equal(example.title, "Select a row");
    assert.match(JSON.stringify(example), /SELECT \* FROM users WHERE id = 7/);
    assert.doesNotMatch(JSON.stringify(example), /example\.sql/);
    const builtWithoutTitle = structuredClone(course);
    delete builtWithoutTitle.chapters[0].blocks[1].title;
    assert.throws(() => validateBuiltCourse(builtWithoutTitle), /title/i);
    builtWithoutTitle.chapters[0].blocks[1].title = " \t ";
    assert.throws(() => validateBuiltCourse(builtWithoutTitle), /title/i);

    const scripts = files
      .filter(([name]) => name.endsWith(".js"))
      .map(([, bytes]) => bytes.toString("utf8"))
      .join("\n");
    assert.doesNotMatch(
      scripts,
      /play\.rust-lang\.org|node:fs|node_modules|sourceMappingURL/,
    );
    assert.ok(files.some(([name]) => name.endsWith(".js")));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("a prose-only course omits Pagecraft code and assets", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hosted-prose-only-"));
  try {
    const output = join(temporary, "output");
    const result = spawnSync(
      process.execPath,
      [
        "src/authoring/build.mjs",
        resolve("tests/fixtures/hosted-reader"),
        output,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: temporary },
      },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const files = await artifactBytes(output);
    const fileNames = files.map(([name]) => name);
    assert.ok(!fileNames.includes("pagecraft.wasm"));
    assert.ok(!fileNames.includes("pagecraft-LICENSE.txt"));
    const scripts = files
      .filter(([name]) => name.endsWith(".js"))
      .map(([, bytes]) => bytes.toString("utf8"))
      .join("\n");
    assert.doesNotMatch(scripts, /pagecraft\.wasm|Pagecraft session/);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("an unknown runtime cannot replace a valid generated artifact", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hosted-unknown-runtime-"));
  try {
    const courseRoot = join(temporary, "course");
    const output = join(temporary, "output");
    await cp(fixture, courseRoot, { recursive: true });

    const initial = build(courseRoot, output, temporary);
    assert.equal(initial.status, 0, initial.stderr || initial.stdout);
    const before = await artifactBytes(output);

    const manifestPath = join(courseRoot, "course.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.chapters[0].blocks[1].runtime = "absent-runtime";
    await writeFile(manifestPath, JSON.stringify(manifest));
    const invalid = build(courseRoot, output, temporary);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /absent-runtime|unknown runtime/i);
    assert.deepEqual(await artifactBytes(output), before);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("a browser bundle failure preserves the previous generated artifact", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hosted-bundle-failure-"));
  try {
    const output = join(temporary, "output");
    const initial = build(fixture, output, temporary);
    assert.equal(initial.status, 0, initial.stderr || initial.stdout);
    const before = await artifactBytes(output);

    const brokenRegistry = join(temporary, "registry.mjs");
    const authoringModule = pathToFileURL(
      resolve("src/modules/pagecraft/authoring.ts"),
    ).href;
    await writeFile(
      brokenRegistry,
      `import { pagecraftAuthorModule } from ${JSON.stringify(authoringModule)};\nexport default [{ ...pagecraftAuthorModule, browserEntry: new URL("./missing-browser.ts", import.meta.url) }];\n`,
    );
    const failed = build(fixture, output, temporary, brokenRegistry);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /missing-browser\.ts|resolve/i);
    assert.deepEqual(await artifactBytes(output), before);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("source markup from an authored file remains inert course data", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hosted-source-markup-"));
  try {
    const courseRoot = join(temporary, "course");
    const output = join(temporary, "output");
    await cp(fixture, courseRoot, { recursive: true });
    const source = "<script>window.readerUnsafeMarkup = true</script>";
    await writeFile(join(courseRoot, "example.sql"), source);

    const result = build(courseRoot, output, temporary);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const course = JSON.parse(
      await readFile(join(output, "course.json"), "utf8"),
    );
    assert.equal(course.chapters[0].blocks[1].source, source);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("a module block needs a nonempty title before replacing generated output", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hosted-module-title-"));
  try {
    const courseRoot = join(temporary, "course");
    const output = join(temporary, "output");
    await cp(fixture, courseRoot, { recursive: true });
    const initial = build(courseRoot, output, temporary);
    assert.equal(initial.status, 0, initial.stderr || initial.stdout);
    const before = await artifactBytes(output);
    const manifestPath = join(courseRoot, "course.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    delete manifest.chapters[0].blocks[1].title;
    await writeFile(manifestPath, JSON.stringify(manifest));

    const invalid = build(courseRoot, output, temporary);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /title|sql-example/i);
    assert.deepEqual(await artifactBytes(output), before);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("a module without Check capability rejects Check intent", async () => {
  const temporary = await mkdtemp(
    join(tmpdir(), "hosted-module-check-intent-"),
  );
  try {
    const courseRoot = join(temporary, "course");
    await cp(fixture, courseRoot, { recursive: true });
    const manifestPath = join(courseRoot, "course.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.chapters[0].blocks[1].checkRevision = 1;
    manifest.chapters[0].blocks[1].exerciseRevision = 1;
    await writeFile(manifestPath, JSON.stringify(manifest));

    const invalid = build(courseRoot, join(temporary, "output"), temporary);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /checkRevision|Check capability/i);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
