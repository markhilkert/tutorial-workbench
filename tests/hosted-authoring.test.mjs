import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function manifest() {
  return {
    formatVersion: 1,
    id: "safe-course",
    revision: 1,
    title: "Safe course",
    chapters: [
      {
        id: "one",
        title: "One",
        blocks: [{ id: "intro", kind: "prose", file: "intro.md" }],
      },
      {
        id: "two",
        title: "Two",
        blocks: [{ id: "next", kind: "prose", file: "next.md" }],
      },
    ],
  };
}

function build(courseRoot, outputDirectory) {
  return spawnSync(
    process.execPath,
    ["src/authoring/build.mjs", courseRoot, outputDirectory],
    { encoding: "utf8" },
  );
}

async function writeCourse(courseRoot, value = manifest()) {
  await mkdir(courseRoot, { recursive: true });
  await writeFile(join(courseRoot, "course.json"), JSON.stringify(value));
  await writeFile(join(courseRoot, "intro.md"), "# Safe introduction\n");
  await writeFile(join(courseRoot, "next.md"), "# Safe next chapter\n");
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

test("invalid manifest leaves an existing generated artifact intact", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hosted-manifest-"));
  try {
    const courseRoot = join(temporary, "course");
    const outputDirectory = join(temporary, "output");
    await writeCourse(courseRoot);
    const initial = build(courseRoot, outputDirectory);
    assert.equal(initial.status, 0, initial.stderr || initial.stdout);
    const original = await artifactBytes(outputDirectory);

    const unsupported = { ...manifest(), formatVersion: 4 };
    await writeFile(
      join(courseRoot, "course.json"),
      JSON.stringify(unsupported),
    );
    assert.notEqual(build(courseRoot, outputDirectory).status, 0);
    assert.deepEqual(await artifactBytes(outputDirectory), original);

    const duplicate = manifest();
    duplicate.chapters[1].blocks[0].id = "intro";
    await writeFile(join(courseRoot, "course.json"), JSON.stringify(duplicate));
    assert.notEqual(build(courseRoot, outputDirectory).status, 0);
    assert.deepEqual(await artifactBytes(outputDirectory), original);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("prose references cannot leave the course root through traversal or symlinks", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hosted-ref-"));
  try {
    const courseRoot = join(temporary, "course");
    const outputDirectory = join(temporary, "output");
    const secret = join(temporary, "synthetic-secret.txt");
    await writeCourse(courseRoot);
    await writeFile(secret, "SYNTHETIC-SECRET");
    const initial = build(courseRoot, outputDirectory);
    assert.equal(initial.status, 0, initial.stderr || initial.stdout);
    const original = await artifactBytes(outputDirectory);

    const traversal = manifest();
    traversal.chapters[0].blocks[0].file = "../synthetic-secret.txt";
    await writeFile(join(courseRoot, "course.json"), JSON.stringify(traversal));
    assert.notEqual(build(courseRoot, outputDirectory).status, 0);
    assert.deepEqual(await artifactBytes(outputDirectory), original);

    await symlink(secret, join(courseRoot, "linked.md"));
    const linked = manifest();
    linked.chapters[0].blocks[0].file = "linked.md";
    await writeFile(join(courseRoot, "course.json"), JSON.stringify(linked));
    assert.notEqual(build(courseRoot, outputDirectory).status, 0);
    assert.deepEqual(await artifactBytes(outputDirectory), original);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("build refuses a directory with unrelated user files", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hosted-output-"));
  try {
    const courseRoot = join(temporary, "course");
    const outputDirectory = join(temporary, "output");
    const controlOutput = join(temporary, "control-output");
    await writeCourse(courseRoot);
    const control = build(courseRoot, controlOutput);
    assert.equal(control.status, 0, control.stderr || control.stdout);
    await mkdir(outputDirectory);
    await writeFile(join(outputDirectory, "keep.txt"), "user data");
    assert.notEqual(build(courseRoot, outputDirectory).status, 0);
    assert.equal(
      await readFile(join(outputDirectory, "keep.txt"), "utf8"),
      "user data",
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
