import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function cli(args, env = process.env) {
  return spawnSync(process.execPath, ["src/authoring/build.mjs", ...args], {
    encoding: "utf8",
    env,
  });
}

test("init creates a portable prose starter that validates and builds in both modes", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-init-"));
  try {
    const target = join(temporary, "course with spaces");
    const noTools = join(temporary, "no-tools");
    await mkdir(noTools);
    const initialized = cli(["init", target, "--id", "example-course"], {
      ...process.env,
      PATH: noTools,
    });
    assert.equal(
      initialized.status,
      0,
      initialized.stderr || initialized.stdout,
    );
    assert.match(initialized.stdout, /init|creat/i);

    const manifest = JSON.parse(
      await readFile(join(target, "course.json"), "utf8"),
    );
    assert.equal(manifest.formatVersion, 3);
    assert.equal(manifest.id, "example-course");
    assert.equal(manifest.chapters.length, 1);
    assert.equal(manifest.chapters[0].blocks.length, 1);
    const block = manifest.chapters[0].blocks[0];
    assert.equal(block.kind, "prose");
    const prose = await readFile(join(target, block.file), "utf8");
    assert.match(prose, /\S/);
    const readme = await readFile(join(target, "README.md"), "utf8");
    assert.match(readme, /tutorial validate/);
    assert.match(readme, /tutorial build/);
    assert.doesNotMatch(
      readme,
      /\/Users\/|\/private\/|node_modules\/tutorial-workbench/,
    );
    assert.deepEqual(
      (await readdir(target)).sort(),
      ["README.md", "course.json", block.file].sort(),
    );

    const checked = cli(["validate", target]);
    assert.equal(checked.status, 0, checked.stderr || checked.stdout);
    const hosted = join(temporary, "hosted");
    const hostedBuild = cli(["build", target, hosted]);
    assert.equal(
      hostedBuild.status,
      0,
      hostedBuild.stderr || hostedBuild.stdout,
    );
    const builtCourse = JSON.parse(
      await readFile(join(hosted, "course.json"), "utf8"),
    );
    assert.equal(builtCourse.id, "example-course");
    assert.match(builtCourse.chapters[0].blocks[0].html, /\S/);
    const standalone = join(temporary, "standalone");
    const standaloneBuild = cli(["build", target, standalone, "--standalone"]);
    assert.equal(
      standaloneBuild.status,
      0,
      standaloneBuild.stderr || standaloneBuild.stdout,
    );
    assert.match(
      await readFile(join(standalone, "index.html"), "utf8"),
      /example-course/,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
