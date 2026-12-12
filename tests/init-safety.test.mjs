import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

function init(target, ...options) {
  return spawnSync(
    process.execPath,
    ["src/authoring/build.mjs", "init", target, ...options],
    { encoding: "utf8" },
  );
}

test("init requires an explicit valid stable ID before creating files", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-init-id-"));
  try {
    for (const options of [
      [],
      ["--id", "Upper-Case"],
      ["--id", "bad/id"],
      ["--id", "example-course", "--unknown"],
      ["--id", "example-course", "extra"],
    ]) {
      const target = join(temporary, "missing-target");
      const result = init(target, ...options);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /init|id|usage/i);
      await assert.rejects(lstat(target), { code: "ENOENT" });
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("init refuses every existing target without changing its bytes or link", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-init-existing-"));
  try {
    const occupiedDirectory = join(temporary, "occupied-directory");
    const emptyDirectory = join(temporary, "empty-directory");
    const occupiedFile = join(temporary, "occupied-file");
    const linkedDirectory = join(temporary, "linked-directory");
    const danglingLink = join(temporary, "dangling-link");
    await mkdir(occupiedDirectory);
    await mkdir(emptyDirectory);
    await writeFile(
      join(occupiedDirectory, "sentinel.txt"),
      "keep directory\n",
    );
    await writeFile(occupiedFile, "keep file\n");
    await symlink(occupiedDirectory, linkedDirectory);
    await symlink(join(temporary, "absent"), danglingLink);

    for (const target of [
      occupiedDirectory,
      emptyDirectory,
      occupiedFile,
      linkedDirectory,
      danglingLink,
    ]) {
      const result = init(target, "--id", "example-course");
      assert.notEqual(result.status, 0, target);
      assert.match(result.stderr, /exist|target|course root/i);
      await lstat(target);
    }
    assert.equal(
      await readFile(join(occupiedDirectory, "sentinel.txt"), "utf8"),
      "keep directory\n",
    );
    assert.equal(await readFile(occupiedFile, "utf8"), "keep file\n");
    assert.deepEqual(await readlink(linkedDirectory), occupiedDirectory);
    assert.deepEqual(await readlink(danglingLink), join(temporary, "absent"));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("init refuses a missing parent without creating directory trees", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-init-parent-"));
  try {
    const parent = join(temporary, "missing-parent");
    const target = join(parent, "course");
    const result = init(target, "--id", "example-course");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /parent|directory|not found|ENOENT/i);
    await assert.rejects(lstat(parent), { code: "ENOENT" });
    await assert.rejects(lstat(target), { code: "ENOENT" });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("init reports or cleans its incomplete target after a later file write fails", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-init-failure-"));
  try {
    const target = join(temporary, "course");
    const unrelated = join(temporary, "unrelated.txt");
    await writeFile(unrelated, "keep unrelated\n");
    const preloader = pathToFileURL(
      resolve("tests/fixtures/init-write-failure.mjs"),
    ).href;
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        preloader,
        "src/authoring/build.mjs",
        "init",
        target,
        "--id",
        "example-course",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /synthetic README write failure/);
    assert.equal(await readFile(unrelated, "utf8"), "keep unrelated\n");

    try {
      await lstat(target);
      assert.match(result.stderr, /incomplete|partial|recover|remove/i);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
