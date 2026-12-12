import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const repository = resolve();

function run(command, args, cwd) {
  return spawnSync(command, args, { cwd, encoding: "utf8", timeout: 30_000 });
}

function succeeded(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result;
}

async function writeAssets(manifestPath, assets) {
  await writeFile(manifestPath, JSON.stringify({ assets }));
}

test("module-owned package assets extend the tarball and reject unsafe destinations", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-package-assets-"));
  try {
    const packageRoot = join(temporary, "package-source");
    const archives = join(temporary, "archives");
    await mkdir(packageRoot);
    await mkdir(archives);
    for (const directory of ["src", "script"]) {
      await cp(join(repository, directory), join(packageRoot, directory), {
        recursive: true,
      });
    }
    for (const filename of [
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      "README.md",
      "CHANGELOG.md",
    ]) {
      await cp(join(repository, filename), join(packageRoot, filename));
    }
    await mkdir(join(packageRoot, "vendor/pagecraft"), { recursive: true });
    await cp(
      join(repository, "vendor/pagecraft/LICENSE"),
      join(packageRoot, "vendor/pagecraft/LICENSE"),
    );
    await symlink(
      join(repository, "node_modules"),
      join(packageRoot, "node_modules"),
      "dir",
    );
    succeeded(run("git", ["init", "-q"], packageRoot));
    succeeded(
      run(
        "git",
        [
          "-c",
          "user.name=Tutorial Workbench",
          "-c",
          "user.email=tutorial-workbench@example.invalid",
          "commit",
          "--allow-empty",
          "-m",
          "chore: seed fixture",
        ],
        packageRoot,
      ),
    );

    const synthetic = join(packageRoot, "src/modules/synthetic");
    await mkdir(synthetic);
    await writeFile(
      join(synthetic, "marker.txt"),
      "synthetic module package bytes\n",
    );
    const manifest = join(synthetic, "package-assets.json");
    const source = "src/modules/synthetic/marker.txt";
    const destination = "modules/synthetic/marker.txt";
    await writeAssets(manifest, [{ source, destination }]);

    const packed = succeeded(
      run(
        "npm",
        ["pack", "--json", "--pack-destination", archives],
        packageRoot,
      ),
    );
    const metadata = JSON.parse(packed.stdout)[0];
    assert.ok(
      metadata.files.some((file) => file.path === `dist/${destination}`),
    );
    const archive = join(archives, metadata.filename);
    const extracted = succeeded(
      run("tar", ["-xOf", archive, `package/dist/${destination}`], packageRoot),
    );
    assert.equal(extracted.stdout, "synthetic module package bytes\n");
    const originalArchive = await readFile(archive);

    for (const invalid of [
      [{ source, destination: "../escape.txt" }],
      [{ source, destination: "modules/pagecraft/pagecraft.wasm" }],
      [{ source: "../outside.txt", destination }],
    ]) {
      await writeAssets(manifest, invalid);
      const refused = run(
        "npm",
        ["pack", "--json", "--pack-destination", archives],
        packageRoot,
      );
      assert.notEqual(
        refused.status,
        0,
        "unsafe module assets must reject packing",
      );
      assert.deepEqual(await readFile(archive), originalArchive);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
