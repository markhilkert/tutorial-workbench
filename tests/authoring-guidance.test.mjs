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
import { createBuiltCourse } from "../src/authoring/course.ts";
import authoringModules from "./fixtures/guidance-course/registry.mjs";

const fixture = resolve("tests/fixtures/guidance-course");
const registry = join(fixture, "registry.mjs");

function build(courseRoot, outputDirectory) {
  return spawnSync(
    process.execPath,
    ["src/authoring/build.mjs", courseRoot, outputDirectory, registry],
    { encoding: "utf8" },
  );
}

async function artifactBytes(outputDirectory) {
  const entries = (await readdir(outputDirectory)).sort();
  return Promise.all(
    entries.map(async (entry) => [
      entry,
      await readFile(join(outputDirectory, entry)),
    ]),
  );
}

test("format 2 guidance is built as safe Markdown and literal source text", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "guidance-build-"));
  try {
    const outputDirectory = join(temporary, "output");
    const result = build(fixture, outputDirectory);
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const course = JSON.parse(
      await readFile(join(outputDirectory, "course.json"), "utf8"),
    );
    const exercise = course.chapters[0].blocks[0];
    assert.equal(course.formatVersion, 2);
    assert.deepEqual(
      exercise.guidance.hints.map(({ id, title }) => ({ id, title })),
      [
        { id: "identify-input", title: "Identify the input" },
        { id: "try-edge", title: "Try an edge case" },
      ],
    );
    assert.match(
      exercise.guidance.hints[0].html,
      /<strong>inclusive<\/strong>/,
    );
    assert.doesNotMatch(exercise.guidance.hints[0].html, /<script>/i);
    assert.equal(
      exercise.guidance.solution.source,
      await readFile(join(fixture, "solution.rs"), "utf8"),
    );
    assert.match(
      exercise.guidance.solution.explanationHtml,
      /<p>The inclusive range includes zero/,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("direct course authoring keeps guidance nonfetching and prose customizable", async () => {
  const manifest = JSON.parse(
    await readFile(join(fixture, "course.json"), "utf8"),
  );
  manifest.chapters[0].blocks.unshift({
    id: "overview",
    kind: "prose",
    file: "overview.md",
  });
  const files = new Map([
    ["overview.md", "Overview."],
    [
      "identify-input.md",
      "![Hint <tag> & data](https://example.invalid/hint.png)\n\n[Reference](https://example.invalid/reference)",
    ],
    [
      "solution.md",
      "![Solution <tag> & data](https://example.invalid/solution.png)\n\n[Unsafe](javascript:alert(1))",
    ],
  ]);
  const built = await createBuiltCourse(
    manifest,
    authoringModules,
    async (reference) =>
      files.get(reference) ?? readFile(join(fixture, reference), "utf8"),
    () => "<p>custom prose</p>",
  );

  assert.equal(built.chapters[0].blocks[0].html, "<p>custom prose</p>");
  const guidance = built.chapters[0].blocks[1].guidance;
  assert.match(
    guidance.hints[0].html,
    /<a href="https:\/\/example\.invalid\/hint\.png">Hint &lt;tag&gt; &amp; data<\/a>/,
  );
  assert.match(
    guidance.solution.explanationHtml,
    /<a href="https:\/\/example\.invalid\/solution\.png">Solution &lt;tag&gt; &amp; data<\/a>/,
  );
  assert.match(
    guidance.hints[0].html,
    /<a href="https:\/\/example\.invalid\/reference">Reference<\/a>/,
  );
  assert.doesNotMatch(
    `${guidance.hints[0].html}${guidance.solution.explanationHtml}`,
    /<img\b|<tag>|<a[^>]+href="javascript:/i,
  );
});

test("invalid guidance references fail before replacing a prior build", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "guidance-paths-"));
  try {
    const courseRoot = join(temporary, "course");
    const outputDirectory = join(temporary, "output");
    await cp(fixture, courseRoot, { recursive: true });
    const initial = build(courseRoot, outputDirectory);
    assert.equal(initial.status, 0, initial.stderr || initial.stdout);
    const original = await artifactBytes(outputDirectory);

    for (const setReference of [
      (guidance) => (guidance.hints[0].file = "../outside.md"),
      (guidance) => (guidance.solution.source = "missing.rs"),
      (guidance) => (guidance.solution.explanation = "../outside.md"),
    ]) {
      const coursePath = join(courseRoot, "course.json");
      const course = JSON.parse(await readFile(coursePath, "utf8"));
      setReference(course.chapters[0].blocks[0].guidance);
      await writeFile(coursePath, JSON.stringify(course));

      const invalid = build(courseRoot, outputDirectory);
      assert.notEqual(invalid.status, 0, invalid.stdout);
      assert.deepEqual(await artifactBytes(outputDirectory), original);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("hint IDs must be valid and unique within guidance", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "guidance-ids-"));
  try {
    const courseRoot = join(temporary, "course");
    const outputDirectory = join(temporary, "output");
    await cp(fixture, courseRoot, { recursive: true });
    const initial = build(courseRoot, outputDirectory);
    assert.equal(initial.status, 0, initial.stderr || initial.stdout);
    const original = await artifactBytes(outputDirectory);

    for (const invalidId of ["not a valid id", "try-edge"]) {
      const coursePath = join(courseRoot, "course.json");
      const course = JSON.parse(await readFile(coursePath, "utf8"));
      course.chapters[0].blocks[0].guidance.hints[0].id = invalidId;
      await writeFile(coursePath, JSON.stringify(course));

      const invalid = build(courseRoot, outputDirectory);
      assert.notEqual(invalid.status, 0, invalid.stdout);
      assert.deepEqual(await artifactBytes(outputDirectory), original);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
