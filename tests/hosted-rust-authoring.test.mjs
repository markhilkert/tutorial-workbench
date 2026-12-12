import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cp,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { rustPlaygroundAuthorModule } from "../src/modules/rust/authoring.ts";

const fixture = resolve("tests/fixtures/hosted-mixed");
const registry = join(fixture, "registry.mjs");

function build(courseRoot, outputDirectory, path) {
  return spawnSync(
    process.execPath,
    ["src/authoring/build.mjs", courseRoot, outputDirectory, registry],
    { encoding: "utf8", env: { ...process.env, PATH: path } },
  );
}

async function artifactBytes(directory) {
  const names = (await readdir(directory)).sort();
  return Promise.all(
    names.map(async (name) => [name, await readFile(join(directory, name))]),
  );
}

test("Rust module prepares Run-only options without a Check harness", async () => {
  const options = await rustPlaygroundAuthorModule.prepareBlock(
    {
      id: "hello-rust",
      title: "Run a Rust example",
      kind: "example",
      language: "rust",
      runtime: "rust-playground",
      sourceReference: "hello.rs",
      source: 'fn main() { println!("hello"); }',
      runtimeOptions: { edition: "2024" },
    },
    {
      readFile: async () => {
        throw new Error("Run-only authoring must not read a harness.");
      },
    },
  );
  assert.deepEqual(options, { edition: "2024" });
});

test("Rust Run-only authoring defaults when runtime options are omitted", async () => {
  const options = await rustPlaygroundAuthorModule.prepareBlock(
    {
      id: "hello-rust",
      title: "Run a Rust example",
      kind: "example",
      language: "rust",
      runtime: "rust-playground",
      sourceReference: "hello.rs",
      source: 'fn main() { println!("hello"); }',
      runtimeOptions: undefined,
    },
    {
      readFile: async () => {
        throw new Error("Run-only authoring must not read a harness.");
      },
    },
  );
  assert.deepEqual(options, { edition: "2024" });
});

test("a mixed hosted course resolves a Rust harness through its registered module without Cargo", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hosted-rust-author-"));
  try {
    const output = join(temporary, "output");
    const result = build(fixture, output, temporary);
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const course = JSON.parse(
      await readFile(join(output, "course.json"), "utf8"),
    );
    const exercise = course.chapters[0].blocks[1];
    assert.equal(exercise.id, "even-sum");
    assert.equal(exercise.language, "rust");
    assert.equal(exercise.runtime, "rust-playground");
    assert.equal(exercise.exerciseRevision, 1);
    assert.equal(exercise.checkRevision, 1);
    assert.match(
      JSON.stringify(exercise.moduleOptions),
      /assert_eq!\(sum_even\(1000\), 250500\)/,
    );
    assert.doesNotMatch(
      JSON.stringify(exercise),
      /even-sum-tests\.rs|executionKey/,
    );
    assert.ok(
      (await artifactBytes(output)).some(
        ([name]) => name === "THIRD-PARTY-NOTICES.txt",
      ),
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("invalid Rust options and escaped harness references preserve a previous artifact", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hosted-rust-invalid-"));
  try {
    const courseRoot = join(temporary, "course");
    const output = join(temporary, "output");
    await cp(fixture, courseRoot, { recursive: true });
    const initial = build(courseRoot, output, temporary);
    assert.equal(initial.status, 0, initial.stderr || initial.stdout);
    const before = await artifactBytes(output);
    const manifestPath = join(courseRoot, "course.json");
    const baseline = JSON.parse(await readFile(manifestPath, "utf8"));

    const invalidOptions = structuredClone(baseline);
    invalidOptions.chapters[0].blocks[1].runtimeOptions.edition = "2099";
    await writeFile(manifestPath, JSON.stringify(invalidOptions));
    const badEdition = build(courseRoot, output, temporary);
    assert.notEqual(badEdition.status, 0);
    assert.match(badEdition.stderr, /even-sum|edition/i);
    assert.deepEqual(await artifactBytes(output), before);

    const disabledWithoutCheck = structuredClone(baseline);
    const disabledBlock = disabledWithoutCheck.chapters[0].blocks[1];
    delete disabledBlock.checkRevision;
    disabledBlock.runtimeOptions = { edition: "2024", run: false };
    await writeFile(manifestPath, JSON.stringify(disabledWithoutCheck));
    const missingCheck = build(courseRoot, output, temporary);
    assert.notEqual(missingCheck.status, 0);
    assert.match(missingCheck.stderr, /Block "even-sum".*Check/i);
    assert.deepEqual(await artifactBytes(output), before);

    const malformedRun = structuredClone(baseline);
    malformedRun.chapters[0].blocks[1].runtimeOptions.run = "false";
    await writeFile(manifestPath, JSON.stringify(malformedRun));
    const malformed = build(courseRoot, output, temporary);
    assert.notEqual(malformed.status, 0);
    assert.match(malformed.stderr, /Block "even-sum".*run/i);
    assert.deepEqual(await artifactBytes(output), before);

    const secret = join(temporary, "synthetic-secret.rs");
    await writeFile(secret, "SYNTHETIC-SECRET");
    const escaped = structuredClone(baseline);
    escaped.chapters[0].blocks[1].runtimeOptions.harnessFile =
      "../synthetic-secret.rs";
    await writeFile(manifestPath, JSON.stringify(escaped));
    const traversal = build(courseRoot, output, temporary);
    assert.notEqual(traversal.status, 0);
    assert.deepEqual(await artifactBytes(output), before);

    await symlink(secret, join(courseRoot, "linked-tests.rs"));
    escaped.chapters[0].blocks[1].runtimeOptions.harnessFile =
      "linked-tests.rs";
    await writeFile(manifestPath, JSON.stringify(escaped));
    const linked = build(courseRoot, output, temporary);
    assert.notEqual(linked.status, 0);
    assert.deepEqual(await artifactBytes(output), before);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("Run-only Rust authoring needs no Check metadata or harness and rejects stray Check options", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hosted-rust-example-"));
  try {
    const courseRoot = join(temporary, "course");
    const output = join(temporary, "output");
    await cp(fixture, courseRoot, { recursive: true });
    await writeFile(
      join(courseRoot, "hello.rs"),
      'fn main() { println!("hello"); }',
    );
    const manifestPath = join(courseRoot, "course.json");
    const course = JSON.parse(await readFile(manifestPath, "utf8"));
    course.chapters[0].blocks.splice(1, 0, {
      id: "hello-rust",
      title: "Run a Rust example",
      kind: "example",
      language: "rust",
      runtime: "rust-playground",
      source: "hello.rs",
      runtimeOptions: { edition: "2024" },
    });
    await writeFile(manifestPath, JSON.stringify(course));

    const result = build(courseRoot, output, temporary);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const builtCourse = JSON.parse(
      await readFile(join(output, "course.json"), "utf8"),
    );
    const example = builtCourse.chapters[0].blocks[1];
    assert.equal(example.title, "Run a Rust example");
    assert.equal(example.source, 'fn main() { println!("hello"); }');
    assert.equal(example.checkRevision, undefined);
    assert.deepEqual(example.moduleOptions, { edition: "2024" });
    const before = await artifactBytes(output);

    course.chapters[0].blocks[1].runtimeOptions.harnessFile =
      "even-sum-tests.rs";
    await writeFile(manifestPath, JSON.stringify(course));
    const invalid = build(courseRoot, output, temporary);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /hello-rust|harnessFile|Check/i);
    assert.deepEqual(await artifactBytes(output), before);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("a Rust Check revision requires an authored exercise revision", async () => {
  const temporary = await mkdtemp(
    join(tmpdir(), "hosted-rust-check-revision-"),
  );
  try {
    const courseRoot = join(temporary, "course");
    await cp(fixture, courseRoot, { recursive: true });
    const manifestPath = join(courseRoot, "course.json");
    const course = JSON.parse(await readFile(manifestPath, "utf8"));
    delete course.chapters[0].blocks[1].exerciseRevision;
    await writeFile(manifestPath, JSON.stringify(course));

    const result = build(courseRoot, join(temporary, "output"), temporary);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /checkRevision.*exerciseRevision/i);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
