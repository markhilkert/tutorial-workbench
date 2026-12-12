import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateBuiltCourse } from "../src/authoring/manifest.ts";

const limit = 16 * 1024 * 1024;

function manifest(blocks) {
  return {
    formatVersion: 3,
    id: "checkpoint-course",
    revision: 1,
    title: "Checkpoint course",
    chapters: [{ id: "basics", title: "Basics", blocks }],
  };
}

function checkpoint(id, file) {
  return {
    id,
    kind: "checkpoint",
    title: `Download ${id}`,
    instructions: "instructions.md",
    file,
  };
}

function build(course, output, standalone = false) {
  return spawnSync(
    process.execPath,
    [
      "src/authoring/build.mjs",
      course,
      output,
      ...(standalone ? ["--standalone"] : []),
    ],
    { encoding: "utf8" },
  );
}

async function outputBytes(output) {
  const names = (await readdir(output)).sort();
  return Promise.all(
    names.map(async (name) => [name, await readFile(join(output, name))]),
  );
}

test("invalid checkpoint file references preserve the prior generated output", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "checkpoint-paths-"));
  try {
    const course = join(temporary, "course");
    const output = join(temporary, "output");
    await mkdir(course);
    await writeFile(join(course, "instructions.md"), "Download this file.\n");
    await writeFile(join(course, "safe.bin"), Buffer.from([0, 255]));
    await writeFile(join(temporary, "outside.bin"), Buffer.from([1, 2]));
    await mkdir(join(course, "directory"));
    await symlink(join(temporary, "outside.bin"), join(course, "escape.bin"));

    await writeFile(
      join(course, "course.json"),
      JSON.stringify(manifest([checkpoint("safe", "safe.bin")])),
    );
    const accepted = build(course, output);
    assert.equal(accepted.status, 0, accepted.stderr || accepted.stdout);
    const original = await outputBytes(output);

    for (const file of [
      "missing.bin",
      "directory",
      "../outside.bin",
      join(temporary, "outside.bin"),
      "escape.bin",
    ]) {
      await writeFile(
        join(course, "course.json"),
        JSON.stringify(manifest([checkpoint("unsafe", file)])),
      );
      const rejected = build(course, output);
      assert.notEqual(rejected.status, 0, `Accepted ${file}`);
      assert.match(rejected.stderr, /Block "unsafe"/);
      assert.deepEqual(await outputBytes(output), original);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("checkpoint payload limit counts decoded bytes across blocks before replacing output", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "checkpoint-limit-"));
  try {
    const course = join(temporary, "course");
    const output = join(temporary, "output");
    await mkdir(course);
    await writeFile(join(course, "instructions.md"), "Download this file.\n");
    await writeFile(join(course, "payload.bin"), Buffer.alloc(limit / 2, 255));
    await writeFile(join(course, "one.bin"), Buffer.from([0]));
    await writeFile(
      join(course, "course.json"),
      JSON.stringify(
        manifest([
          checkpoint("first", "payload.bin"),
          checkpoint("second", "payload.bin"),
        ]),
      ),
    );
    const accepted = build(course, output, true);
    assert.equal(accepted.status, 0, accepted.stderr || accepted.stdout);
    const original = await outputBytes(output);

    await writeFile(
      join(course, "course.json"),
      JSON.stringify(
        manifest([
          checkpoint("first", "payload.bin"),
          checkpoint("second", "payload.bin"),
          checkpoint("over", "one.bin"),
        ]),
      ),
    );
    const rejected = build(course, output, true);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /16 MiB|16777216|size limit/i);
    assert.deepEqual(await outputBytes(output), original);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("unsafe checkpoint basename is rejected instead of suggested as a download", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "checkpoint-name-"));
  try {
    const course = join(temporary, "course");
    const output = join(temporary, "output");
    await mkdir(course);
    await writeFile(join(course, "instructions.md"), "Download this file.\n");
    for (const file of ["CON", "CON.txt", "trailing.", "bad name "]) {
      await writeFile(join(course, file), Buffer.from([1]));
      await writeFile(
        join(course, "course.json"),
        JSON.stringify(manifest([checkpoint("unsafe", file)])),
      );
      const rejected = build(course, output);
      assert.notEqual(rejected.status, 0, `Accepted ${file}`);
      assert.match(rejected.stderr, /unsafe|filename|portable/i);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("C1 control filenames are rejected while ordinary Unicode remains portable", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "checkpoint-c1-name-"));
  try {
    const course = join(temporary, "course");
    const output = join(temporary, "output");
    await mkdir(course);
    await writeFile(join(course, "instructions.md"), "Save this file.\n");
    for (const filename of [
      "report\u0080.bin",
      "report\u0085.bin",
      "report\u009f.bin",
    ]) {
      await writeFile(join(course, filename), Buffer.from([0, 255]));
      await writeFile(
        join(course, "course.json"),
        JSON.stringify(manifest([checkpoint("named-file", filename)])),
      );
      const rejected = build(course, output);
      assert.notEqual(
        rejected.status,
        0,
        `Accepted ${JSON.stringify(filename)}`,
      );
      assert.match(rejected.stderr, /filename|portable|control/i);
    }

    const unicodeFilename = "résumé-例.bin";
    await writeFile(join(course, unicodeFilename), Buffer.from([0, 255]));
    await writeFile(
      join(course, "course.json"),
      JSON.stringify(manifest([checkpoint("named-file", unicodeFilename)])),
    );
    const accepted = build(course, output);
    assert.equal(accepted.status, 0, accepted.stderr || accepted.stdout);
    const built = JSON.parse(
      await readFile(join(output, "course.json"), "utf8"),
    );
    assert.equal(built.chapters[0].blocks[0].filename, unicodeFilename);

    for (const filename of [
      "report\u0080.bin",
      "report\u0085.bin",
      "report\u009f.bin",
    ]) {
      const malformed = structuredClone(built);
      malformed.chapters[0].blocks[0].filename = filename;
      assert.throws(
        () => validateBuiltCourse(malformed),
        /filename|portable|control/i,
      );
    }
    assert.equal(
      validateBuiltCourse(built).chapters[0].blocks[0].filename,
      unicodeFilename,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("built checkpoint validates encoded bytes, declared size, and format boundary", () => {
  const course = {
    formatVersion: 3,
    frameworkApiVersion: 1,
    id: "checkpoint-course",
    revision: 1,
    title: "Checkpoint course",
    chapters: [
      {
        id: "basics",
        title: "Basics",
        blocks: [
          {
            id: "row-codec",
            kind: "checkpoint",
            title: "Download row codec",
            instructionsHtml: "<p>Save this file.</p>",
            filename: "row-codec.bin",
            size: 2,
            contentBase64: Buffer.from([0, 255]).toString("base64"),
          },
        ],
      },
    ],
  };
  assert.equal(validateBuiltCourse(course).chapters[0].blocks[0].size, 2);

  const block = course.chapters[0].blocks[0];
  for (const fields of [
    { size: 1 },
    { contentBase64: "AA!!" },
    { filename: "CON" },
    { filename: "CON.txt" },
    { size: limit + 1, contentBase64: "AA==" },
    { size: 1, contentBase64: "A".repeat(Math.ceil((limit + 1) / 3) * 4) },
  ]) {
    assert.throws(
      () =>
        validateBuiltCourse({
          ...course,
          chapters: [
            { ...course.chapters[0], blocks: [{ ...block, ...fields }] },
          ],
        }),
      /checkpoint|base64|size|filename|16 MiB/i,
    );
  }
  assert.throws(
    () => validateBuiltCourse({ ...course, formatVersion: 2 }),
    /unsupported|checkpoint|kind/i,
  );
});

test("oversized built checkpoint data is rejected before its content scan", () => {
  const block = {
    id: "one",
    kind: "checkpoint",
    title: "Download one",
    instructionsHtml: "<p>Save this.</p>",
    filename: "one.bin",
    size: 1,
    contentBase64: "AA==",
  };
  const course = {
    formatVersion: 3,
    frameworkApiVersion: 1,
    id: "checkpoint-course",
    revision: 1,
    title: "Checkpoint course",
    chapters: [{ id: "basics", title: "Basics", blocks: [block] }],
  };
  const withBlocks = (blocks) => ({
    ...course,
    chapters: [{ ...course.chapters[0], blocks }],
  });
  assert.throws(
    () =>
      validateBuiltCourse(
        withBlocks([{ ...block, size: limit + 1, contentBase64: "!!!!" }]),
      ),
    /size limit|encoded length|exceeds/i,
  );
  const maxEncodedLength = Math.ceil(limit / 3) * 4;
  assert.throws(
    () =>
      validateBuiltCourse(
        withBlocks([
          {
            ...block,
            size: 0,
            contentBase64: `!${"A".repeat(maxEncodedLength + 3)}`,
          },
        ]),
      ),
    /size limit|encoded length|exceeds/i,
  );
  assert.throws(
    () =>
      validateBuiltCourse(
        withBlocks([
          block,
          { ...block, id: "two", size: limit, contentBase64: "!!!!" },
        ]),
      ),
    /size limit|encoded length|exceeds/i,
  );
});
