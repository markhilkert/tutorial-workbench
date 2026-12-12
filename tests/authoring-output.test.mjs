import assert from "node:assert/strict";
import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("refuses a generated output whose marker is a symlink", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hosted-marker-"));
  try {
    const courseRoot = join(temporary, "course");
    const outputDirectory = join(temporary, "output");
    const externalMarker = join(temporary, "marker.json");
    await mkdir(courseRoot);
    await writeFile(
      join(courseRoot, "course.json"),
      JSON.stringify({
        formatVersion: 1,
        id: "marker-course",
        revision: 1,
        title: "Marker course",
        chapters: [
          {
            id: "chapter",
            title: "Chapter",
            blocks: [{ id: "intro", kind: "prose", file: "intro.md" }],
          },
        ],
      }),
    );
    await writeFile(join(courseRoot, "intro.md"), "# Intro\n");

    const build = spawnSync(
      process.execPath,
      ["src/authoring/build.mjs", courseRoot, outputDirectory],
      { encoding: "utf8" },
    );
    assert.equal(build.status, 0, build.stderr || build.stdout);

    const readerBefore = await readFile(join(outputDirectory, "reader.js"));
    const markerPath = join(
      outputDirectory,
      ".tutorial-workbench-generated.json",
    );
    const marker = await readFile(markerPath);
    await writeFile(externalMarker, marker);
    await unlink(markerPath);
    await symlink(externalMarker, markerPath);

    const replacement = spawnSync(
      process.execPath,
      ["src/authoring/build.mjs", courseRoot, outputDirectory],
      { encoding: "utf8" },
    );
    assert.notEqual(replacement.status, 0);
    assert.deepEqual(
      await readFile(join(outputDirectory, "reader.js")),
      readerBefore,
    );
    assert.equal((await lstat(markerPath)).isSymbolicLink(), true);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
