import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("validate accepts a checkpoint course without generating output", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-validate-"));
  try {
    const course = join(temporary, "course with spaces");
    const existingOutput = join(temporary, "existing-output");
    await mkdir(course);
    await mkdir(existingOutput);
    await writeFile(join(existingOutput, "sentinel.txt"), "keep this output\n");
    await writeFile(join(course, "intro.md"), "# Introduction\n");
    await writeFile(join(course, "instructions.md"), "Download the data.\n");
    await writeFile(join(course, "data.bin"), Buffer.from([0, 255, 13]));
    await writeFile(
      join(course, "course.json"),
      JSON.stringify({
        formatVersion: 3,
        id: "validate-course",
        revision: 1,
        title: "Validate course",
        chapters: [
          {
            id: "start",
            title: "Start",
            blocks: [
              { id: "intro", kind: "prose", file: "intro.md" },
              {
                id: "data",
                kind: "checkpoint",
                title: "Data",
                instructions: "instructions.md",
                file: "data.bin",
              },
            ],
          },
        ],
      }),
    );
    const courseFiles = (await readdir(course)).sort();

    const result = spawnSync(
      process.execPath,
      ["src/authoring/build.mjs", "validate", course],
      { encoding: "utf8" },
    );

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /validat/i);
    assert.deepEqual((await readdir(course)).sort(), courseFiles);
    assert.deepEqual((await readdir(temporary)).sort(), [
      "course with spaces",
      "existing-output",
    ]);
    assert.equal(
      await readFile(join(existingOutput, "sentinel.txt"), "utf8"),
      "keep this output\n",
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("validate rejects malformed authored content before touching prior output", async () => {
  const temporary = await mkdtemp(
    join(tmpdir(), "tutorial-validate-failures-"),
  );
  try {
    const course = join(temporary, "course");
    const output = join(temporary, "prior-output");
    await mkdir(course);
    await mkdir(output);
    await writeFile(join(output, "sentinel.txt"), "keep\n");
    await writeFile(join(course, "intro.md"), "# Intro\n");
    await writeFile(join(course, "instructions.md"), "Download.\n");
    await writeFile(join(course, "small.bin"), Buffer.from([0, 255]));
    const manifestPath = join(course, "course.json");
    const valid = {
      formatVersion: 3,
      id: "validate-failures",
      revision: 1,
      title: "Validate failures",
      chapters: [
        {
          id: "start",
          title: "Start",
          blocks: [
            { id: "intro", kind: "prose", file: "intro.md" },
            {
              id: "download",
              kind: "checkpoint",
              title: "Download",
              instructions: "instructions.md",
              file: "small.bin",
            },
          ],
        },
      ],
    };
    const variants = [
      {
        change: (manifest) => {
          manifest.formatVersion = 4;
        },
        diagnostic: /format|version/i,
      },
      {
        change: (manifest) => {
          manifest.chapters[0].blocks[1].id = "intro";
        },
        diagnostic: /duplicate.*intro|intro.*duplicate/i,
      },
      {
        change: (manifest) => {
          manifest.chapters[0].blocks[0].file = "missing.md";
        },
        diagnostic: /intro.*missing\.md|missing\.md.*intro/i,
      },
      {
        change: (manifest) => {
          manifest.chapters[0].blocks[1].file = "large.bin";
        },
        diagnostic: /download.*large\.bin|large\.bin.*download/i,
      },
    ];
    await writeFile(
      join(course, "large.bin"),
      Buffer.alloc(16 * 1024 * 1024 + 1),
    );

    for (const { change, diagnostic } of variants) {
      const manifest = structuredClone(valid);
      change(manifest);
      await writeFile(manifestPath, JSON.stringify(manifest));
      const result = spawnSync(
        process.execPath,
        ["src/authoring/build.mjs", "validate", course],
        { encoding: "utf8" },
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, diagnostic);
      assert.equal(
        await readFile(join(output, "sentinel.txt"), "utf8"),
        "keep\n",
      );
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("validate accepts existing format 1 and 2 authored courses", () => {
  for (const [course, registry] of [
    ["tests/fixtures/hosted-reader"],
    [
      "tests/fixtures/guidance-course",
      "tests/fixtures/guidance-course/registry.mjs",
    ],
  ]) {
    const result = spawnSync(
      process.execPath,
      [
        "src/authoring/build.mjs",
        "validate",
        course,
        ...(registry ? [registry] : []),
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }
});

test("invalid selected runtime options name the offending authored block in validate and build", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-validate-options-"));
  try {
    const course = join(temporary, "course");
    const output = join(temporary, "output");
    const registry = resolve("tests/fixtures/hosted-modules/registry.mjs");
    await cp(resolve("tests/fixtures/hosted-modules"), course, {
      recursive: true,
    });
    const initial = spawnSync(
      process.execPath,
      ["src/authoring/build.mjs", course, output, registry],
      { encoding: "utf8" },
    );
    assert.equal(initial.status, 0, initial.stderr || initial.stdout);
    const priorFiles = await Promise.all(
      (await readdir(output))
        .sort()
        .map(async (name) => [name, await readFile(join(output, name))]),
    );

    const manifestPath = join(course, "course.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.chapters[1].blocks[1].runtimeOptions.lifetime = "invalid";
    await writeFile(manifestPath, JSON.stringify(manifest));

    for (const args of [
      ["validate", course, registry],
      [course, output, registry],
    ]) {
      const result = spawnSync(
        process.execPath,
        ["src/authoring/build.mjs", ...args],
        { encoding: "utf8" },
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Block "lab-two"/);
      assert.match(result.stderr, /Pagecraft lifetime/);
      assert.doesNotMatch(result.stderr, /Block "lab-one"/);
      assert.deepEqual(
        await Promise.all(
          (await readdir(output))
            .sort()
            .map(async (name) => [name, await readFile(join(output, name))]),
        ),
        priorFiles,
      );
    }

    const rustCourse = join(temporary, "rust-course");
    const rustRegistry = resolve("tests/fixtures/guidance-course/registry.mjs");
    await cp(resolve("tests/fixtures/guidance-course"), rustCourse, {
      recursive: true,
    });
    const rustManifestPath = join(rustCourse, "course.json");
    const rustManifest = JSON.parse(await readFile(rustManifestPath, "utf8"));
    rustManifest.chapters[0].blocks[0].runtimeOptions.edition = "2099";
    await writeFile(rustManifestPath, JSON.stringify(rustManifest));
    const rustInvalid = spawnSync(
      process.execPath,
      ["src/authoring/build.mjs", "validate", rustCourse, rustRegistry],
      { encoding: "utf8" },
    );
    assert.notEqual(rustInvalid.status, 0);
    assert.match(rustInvalid.stderr, /Block "even-sum"/);
    assert.match(rustInvalid.stderr, /edition/i);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
