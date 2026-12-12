import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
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

const repository = resolve();
const fixture = resolve("tests/fixtures/hosted-mixed");
const packageVersion = JSON.parse(
  await readFile(join(repository, "package.json"), "utf8"),
).version;
const archiveName = `tutorial-workbench-${packageVersion}.tgz`;

function run(command, args, cwd, env = process.env) {
  return spawnSync(command, args, { cwd, env, encoding: "utf8" });
}

function succeeded(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

async function bytes(directory) {
  const names = (await readdir(directory)).sort();
  return Promise.all(
    names.map(async (name) => [name, await readFile(join(directory, name))]),
  );
}

function firstShellBlock(markdown) {
  const match = markdown.match(/```sh\n([\s\S]*?)\n```/);
  assert.ok(match, "expected a shipped shell command block");
  return match[1];
}

function assertSeparatedNotices(notices, apacheText) {
  assert.ok(
    notices.some(
      ({ title, text }) =>
        /Tutorial Workbench/i.test(title) && text.includes(apacheText.trim()),
    ),
    "the reader must expose the complete Workbench license with its own label",
  );
  assert.ok(
    notices.some(({ text }) => text.includes("Package: @codemirror/")),
    "bundled dependency notices must remain separate",
  );
  assert.ok(
    notices.some(({ text }) => text.includes("Pagecraft contributors")),
    "the Pagecraft MIT notice must remain separate",
  );
}

test("a vendored private package installs and builds an independent mixed course", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-package-consumer-"));
  try {
    const checkout = join(temporary, "course-checkout");
    const vendor = join(checkout, "vendor");
    await mkdir(vendor, { recursive: true });
    await cp(fixture, checkout, { recursive: true });

    const pack = run(
      "npm",
      ["pack", "--json", "--pack-destination", vendor],
      repository,
    );
    succeeded(pack);
    const archives = JSON.parse(pack.stdout);
    assert.equal(archives[0].filename, archiveName);
    const packedPaths = archives[0].files.map((file) => file.path);
    assert.ok(packedPaths.includes("LICENSE"));
    assert.ok(packedPaths.includes("dist/RELEASE.json"));
    assert.ok(packedPaths.includes("dist/modules/pagecraft/pagecraft.wasm"));
    assert.ok(
      packedPaths.includes("dist/modules/pagecraft/pagecraft-LICENSE.txt"),
    );
    assert.ok(packedPaths.includes("CHANGELOG.md"));
    assert.ok(
      packedPaths.every(
        (path) =>
          !/(?:^|\/)(?:\.agents|\.atd|\.local|node_modules|tests)(?:\/|$)/.test(
            path,
          ) && !path.endsWith(".map"),
      ),
    );
    const archive = join(vendor, archiveName);
    const digest = createHash("sha256")
      .update(await readFile(archive))
      .digest("hex");
    await writeFile(
      join(vendor, `${archiveName}.sha256`),
      `${digest}  ${archiveName}\n`,
    );

    await writeFile(
      join(checkout, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        dependencies: { "tutorial-workbench": `file:vendor/${archiveName}` },
      }),
    );
    await writeFile(
      join(checkout, "registry.mjs"),
      [
        'import { rustPlaygroundAuthorModule } from "tutorial-workbench/modules/rust";',
        'import { pagecraftAuthorModule } from "tutorial-workbench/modules/pagecraft";',
        "export default [rustPlaygroundAuthorModule, pagecraftAuthorModule];",
        "",
      ].join("\n"),
    );
    const npmOptions = ["--no-audit", "--no-fund"];
    succeeded(
      run("npm", ["install", "--package-lock-only", ...npmOptions], checkout),
    );
    const lock = JSON.parse(
      await readFile(join(checkout, "package-lock.json"), "utf8"),
    );
    assert.equal(
      lock.packages[""].dependencies["tutorial-workbench"],
      `file:vendor/${archiveName}`,
    );
    succeeded(run("npm", ["ci", ...npmOptions], checkout));

    const packageManifest = JSON.parse(
      await readFile(
        join(checkout, "node_modules/tutorial-workbench/package.json"),
        "utf8",
      ),
    );
    assert.equal(packageManifest.version, packageVersion);
    assert.equal(packageManifest.private, true);
    assert.equal(packageManifest.license, "Apache-2.0");
    assert.ok(packageManifest.dependencies.esbuild);
    const apacheText = await readFile(
      join(checkout, "node_modules/tutorial-workbench/LICENSE"),
      "utf8",
    );
    assert.match(apacheText, /Apache License\s+Version 2\.0, January 2004/);
    assert.match(
      apacheText,
      /TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION/,
    );
    const release = JSON.parse(
      await readFile(
        join(checkout, "node_modules/tutorial-workbench/dist/RELEASE.json"),
        "utf8",
      ),
    );
    assert.equal(release.version, packageVersion);
    assert.match(release.sourceRevision, /^[a-f0-9]{40}$/);
    const cli = join(checkout, "node_modules/.bin/tutorial");
    const output = join(temporary, "hosted");
    const restrictedPath = join(temporary, "no-rust-tools");
    await mkdir(restrictedPath);

    await t.test(
      "installed CLI validates and builds a separate synthetic companion course",
      async () => {
        const installedGuide = await readFile(
          join(
            checkout,
            "node_modules/tutorial-workbench/docs/flash-companion-pilot.md",
          ),
          "utf8",
        );
        assert.match(installedGuide, /companions\.json/);
        assert.match(installedGuide, /FLASH_ME_TUTORIAL_CATALOG_DIR/);
        assert.match(installedGuide, /offline/i);
        assert.match(
          await readFile(
            join(checkout, "node_modules/tutorial-workbench/README.md"),
            "utf8",
          ),
          /flash-companion-pilot\.md/,
        );
        const course = join(temporary, "companion-course");
        const privateOutput = join(temporary, "companion-private-output");
        const offlineOutput = join(temporary, "companion-offline-output");
        await mkdir(course);
        await writeFile(
          join(course, "course.json"),
          JSON.stringify({
            formatVersion: 3,
            id: "lab-a",
            revision: 1,
            title: "Lab A",
            chapters: [
              {
                id: "intro",
                title: "Introduction",
                blocks: [{ id: "welcome", kind: "prose", file: "welcome.md" }],
              },
            ],
          }),
        );
        await writeFile(join(course, "welcome.md"), "# Welcome\n");
        const catalog = {
          version: 1,
          course_id: "lab-a",
          deck: "Lab A",
          sections: [
            {
              chapter_id: "intro",
              section_id: "welcome",
              trigger: "manual",
              cards: [
                {
                  id: "first",
                  front: "Synthetic first?",
                  back: "Synthetic answer.",
                },
              ],
            },
          ],
        };
        await writeFile(
          join(course, "companions.json"),
          JSON.stringify(catalog),
        );
        succeeded(run(process.execPath, [cli, "validate", course], checkout));
        succeeded(
          run(
            process.execPath,
            [cli, "build", course, privateOutput, "--flash-companions"],
            checkout,
          ),
        );
        succeeded(
          run(
            process.execPath,
            [cli, "build", course, offlineOutput, "--standalone"],
            checkout,
          ),
        );
        for (const file of await readdir(privateOutput)) {
          assert.equal(
            (await readFile(join(privateOutput, file))).includes(
              "Synthetic first?",
            ),
            false,
          );
        }
        assert.ok((await readdir(offlineOutput)).includes("index.html"));
        catalog.sections[0].section_id = "missing";
        await writeFile(
          join(course, "companions.json"),
          JSON.stringify(catalog),
        );
        assert.notEqual(
          run(process.execPath, [cli, "validate", course], checkout).status,
          0,
        );
      },
    );

    await t.test(
      "shipped local install handoff creates and builds a child course without a global command",
      async () => {
        const secondCheckout = join(temporary, "another checkout with spaces");
        await mkdir(secondCheckout);
        await cp(join(checkout, "vendor"), join(secondCheckout, "vendor"), {
          recursive: true,
        });
        await cp(
          join(checkout, "package.json"),
          join(secondCheckout, "package.json"),
        );
        await cp(
          join(checkout, "package-lock.json"),
          join(secondCheckout, "package-lock.json"),
        );
        succeeded(
          run("npm", ["ci", "--offline", ...npmOptions], secondCheckout),
        );
        await symlink(process.execPath, join(restrictedPath, "node"));
        const restricted = { ...process.env, PATH: restrictedPath };
        const installedReadme = await readFile(
          join(checkout, "node_modules/tutorial-workbench/README.md"),
          "utf8",
        );
        const startSection = installedReadme.split("## Start a course\n")[1];
        assert.ok(startSection, "expected shipped start section");
        const startCommand = firstShellBlock(startSection.split("\n## ")[0]);

        async function followInstructions(installRoot) {
          assert.notEqual(
            run(
              "/bin/sh",
              ["-c", "command -v tutorial"],
              installRoot,
              restricted,
            ).status,
            0,
          );
          succeeded(
            run(
              "/bin/sh",
              ["-eu", "-c", startCommand],
              installRoot,
              restricted,
            ),
          );
          const course = join(installRoot, "my-course");
          const generatedReadme = await readFile(
            join(course, "README.md"),
            "utf8",
          );
          succeeded(
            run(
              "/bin/sh",
              ["-eu", "-c", firstShellBlock(generatedReadme)],
              course,
              restricted,
            ),
          );
          assert.deepEqual(
            (await readdir(join(course, "build-standalone"))).sort(),
            [".tutorial-workbench-generated.json", "index.html"],
          );
          assert.ok(
            (await readdir(join(course, "build"))).includes("reader.js"),
          );
          return Promise.all(
            ["README.md", "course.json", "welcome.md"].map((name) =>
              readFile(join(course, name)),
            ),
          );
        }

        const firstFiles = await followInstructions(checkout);
        const secondFiles = await followInstructions(secondCheckout);
        assert.deepEqual(secondFiles, firstFiles);
        for (const content of secondFiles) {
          const text = content.toString();
          assert.ok(!text.includes(checkout));
          assert.ok(!text.includes(secondCheckout));
        }
      },
    );

    await t.test(
      "installed init validates and builds without Rust tools",
      async () => {
        const starter = join(temporary, "new course with spaces");
        const restricted = { ...process.env, PATH: restrictedPath };
        succeeded(
          run(
            process.execPath,
            [cli, "init", starter, "--id", "new-course"],
            checkout,
            restricted,
          ),
        );
        const manifest = JSON.parse(
          await readFile(join(starter, "course.json"), "utf8"),
        );
        assert.equal(manifest.formatVersion, 3);
        assert.equal(manifest.id, "new-course");
        assert.equal(manifest.chapters[0].blocks[0].kind, "prose");
        assert.deepEqual((await readdir(starter)).sort(), [
          "README.md",
          "course.json",
          "welcome.md",
        ]);
        succeeded(
          run(
            process.execPath,
            [cli, "validate", starter],
            checkout,
            restricted,
          ),
        );
        for (const standalone of [false, true]) {
          const built = join(
            temporary,
            standalone ? "new-standalone" : "new-hosted",
          );
          const arguments_ = [cli, "build", starter, built];
          if (standalone) arguments_.push("--standalone");
          succeeded(run(process.execPath, arguments_, checkout, restricted));
          const builtFiles = await readdir(built);
          assert.ok(builtFiles.includes("index.html"));
          if (standalone) {
            assert.match(
              await readFile(join(built, "index.html"), "utf8"),
              /new-course/,
            );
          } else {
            const builtCourse = JSON.parse(
              await readFile(join(built, "course.json"), "utf8"),
            );
            assert.equal(builtCourse.id, "new-course");
          }
        }
        const refused = run(
          process.execPath,
          [cli, "init", starter, "--id", "another-course"],
          checkout,
          restricted,
        );
        assert.notEqual(refused.status, 0);
        assert.equal(
          JSON.parse(await readFile(join(starter, "course.json"), "utf8")).id,
          "new-course",
        );
      },
    );

    await t.test(
      "installed validate checks a mixed format 3 course without output or Rust tools",
      async () => {
        const validatedCourse = join(temporary, "course with spaces");
        await cp(resolve("tests/fixtures/guidance-course"), validatedCourse, {
          recursive: true,
        });
        await writeFile(
          join(validatedCourse, "intro.md"),
          "# Before you begin\n",
        );
        await writeFile(
          join(validatedCourse, "instructions.md"),
          "Download the bytes.\n",
        );
        await writeFile(
          join(validatedCourse, "payload.bin"),
          Buffer.from([0, 255, 10]),
        );
        const manifestPath = join(validatedCourse, "course.json");
        const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
        manifest.formatVersion = 3;
        manifest.chapters[0].blocks.unshift({
          id: "intro",
          kind: "prose",
          file: "intro.md",
        });
        manifest.chapters[0].blocks.push({
          id: "download",
          kind: "checkpoint",
          title: "Sample data",
          instructions: "instructions.md",
          file: "payload.bin",
        });
        await writeFile(manifestPath, JSON.stringify(manifest));
        const beforeCourse = (await readdir(validatedCourse)).sort();
        const beforeTemporary = (await readdir(temporary)).sort();
        const restricted = { ...process.env, PATH: restrictedPath };

        const checked = run(
          process.execPath,
          [cli, "validate", validatedCourse, join(checkout, "registry.mjs")],
          checkout,
          restricted,
        );
        succeeded(checked);
        assert.match(checked.stdout, /validat/i);
        assert.deepEqual((await readdir(validatedCourse)).sort(), beforeCourse);
        assert.deepEqual((await readdir(temporary)).sort(), beforeTemporary);

        const help = run(
          process.execPath,
          [cli, "--help"],
          checkout,
          restricted,
        );
        succeeded(help);
        assert.match(help.stdout, /validate <courseRoot>/);
        assert.match(help.stdout, /build <courseRoot>/);

        manifest.chapters[0].blocks[2].file = "missing.bin";
        await writeFile(manifestPath, JSON.stringify(manifest));
        const invalid = run(
          process.execPath,
          [cli, "validate", validatedCourse, join(checkout, "registry.mjs")],
          checkout,
          restricted,
        );
        assert.notEqual(invalid.status, 0);
        assert.match(
          invalid.stderr,
          /download.*missing\.bin|missing\.bin.*download/i,
        );
        assert.deepEqual((await readdir(temporary)).sort(), beforeTemporary);

        const malformed = run(
          process.execPath,
          [cli, "validate", validatedCourse, "extra-one", "extra-two"],
          checkout,
          restricted,
        );
        assert.notEqual(malformed.status, 0);
        assert.match(malformed.stderr, /Usage:.*validate/s);
      },
    );

    await t.test(
      "shipped interactive author guide builds its complete example without framework source or Rust tools",
      async (guideTest) => {
        const installedRoot = join(checkout, "node_modules/tutorial-workbench");
        const installedReadme = await readFile(
          join(installedRoot, "README.md"),
          "utf8",
        );
        const section = installedReadme.split(
          "## Build an interactive course\n",
        )[1];
        assert.ok(
          section,
          "expected an interactive authoring path in the shipped README",
        );
        assert.match(section, /docs\/interactive-authoring\.md/);
        const commands = firstShellBlock(section.split("\n## ")[0]);
        const guide = await readFile(
          join(installedRoot, "docs/interactive-authoring.md"),
          "utf8",
        );
        assert.match(guide, /validate/i);
        assert.match(guide, /rustc/i);
        assert.match(guide, /browser/i);

        for (const [tool, source] of [
          ["node", process.execPath],
          ["cp", "/bin/cp"],
        ]) {
          await symlink(source, join(restrictedPath, tool)).catch((error) => {
            if (error.code !== "EEXIST") throw error;
          });
        }
        const noRust = { ...process.env, PATH: restrictedPath };
        assert.notEqual(
          run("/bin/sh", ["-c", "command -v rustc"], checkout, noRust).status,
          0,
        );
        succeeded(run("/bin/sh", ["-eu", "-c", commands], checkout, noRust));

        const courseRoot = join(checkout, "interactive-course");
        const authored = JSON.parse(
          await readFile(join(courseRoot, "course.json"), "utf8"),
        );
        assert.equal(authored.formatVersion, 3);
        assert.deepEqual(
          authored.chapters[0].blocks.map((block) => block.kind),
          ["prose", "example", "exercise", "lab", "checkpoint"],
        );
        const exercise = authored.chapters[0].blocks[2];
        assert.equal(exercise.runtimeOptions.run, false);
        assert.ok(exercise.guidance.solution.source);
        const solutionPath = join(
          courseRoot,
          exercise.guidance.solution.source,
        );
        const solution = await readFile(solutionPath);
        const built = JSON.parse(
          await readFile(
            join(checkout, "interactive-hosted/course.json"),
            "utf8",
          ),
        );
        assert.equal(
          built.chapters[0].blocks[2].guidance.solution.source,
          solution.toString("utf8"),
        );
        assert.ok(
          (await readdir(join(checkout, "interactive-hosted"))).includes(
            "pagecraft.wasm",
          ),
        );
        assert.ok(
          (await readdir(join(checkout, "interactive-standalone"))).includes(
            "index.html",
          ),
        );

        const spacedCheckout = join(
          temporary,
          "interactive install with spaces",
        );
        await mkdir(spacedCheckout);
        await cp(join(checkout, "vendor"), join(spacedCheckout, "vendor"), {
          recursive: true,
        });
        for (const name of ["package.json", "package-lock.json"]) {
          await cp(join(checkout, name), join(spacedCheckout, name));
        }
        succeeded(
          run("npm", ["ci", "--offline", ...npmOptions], spacedCheckout),
        );
        succeeded(
          run("/bin/sh", ["-eu", "-c", commands], spacedCheckout, noRust),
        );
        assert.deepEqual(
          await readFile(
            join(spacedCheckout, "interactive-course/course.json"),
          ),
          await readFile(join(courseRoot, "course.json")),
        );
        assert.ok(
          (
            await readdir(join(spacedCheckout, "interactive-standalone"))
          ).includes("index.html"),
        );

        const verifierSection = guide.split(
          "## Verify the Rust solution locally\n",
        )[1];
        assert.ok(
          verifierSection,
          "expected a documented local Rust verification command",
        );
        const verifier = firstShellBlock(verifierSection.split("\n## ")[0]);
        const rustc = run("rustc", ["--version"], checkout);
        await guideTest.test(
          "the local verifier checks the same source the learner sees",
          { skip: rustc.status !== 0 },
          async () => {
            const verified = run("/bin/sh", ["-c", verifier], checkout);
            succeeded(verified);
            for (const name of exercise.runtimeOptions.expectedTests) {
              assert.ok(verified.stdout.includes(`test ${name} ... ok`));
            }
            assert.ok(
              verified.stdout.includes(
                `test result: ok. ${exercise.runtimeOptions.expectedTests.length} passed; 0 failed; 0 ignored;`,
              ),
            );
            assert.deepEqual(await readFile(solutionPath), solution);
            const parentShell = [
              "temporary=parent-marker",
              "trap 'printf parent-trap-kept' 0",
              verifier,
              '[ "$temporary" = parent-marker ]',
            ].join("\n");
            const isolated = run("/bin/sh", ["-c", parentShell], checkout);
            succeeded(isolated);
            assert.match(isolated.stdout, /parent-trap-kept$/);
            const starterPath = join(courseRoot, exercise.source);
            const starter = await readFile(starterPath);
            try {
              await writeFile(starterPath, solution);
              const passingStarter = run("/bin/sh", ["-c", verifier], checkout);
              assert.notEqual(passingStarter.status, 0);
            } finally {
              await writeFile(starterPath, starter);
            }
            try {
              await writeFile(solutionPath, starter);
              const changed = run("/bin/sh", ["-c", verifier], checkout);
              assert.notEqual(changed.status, 0);
              assert.match(changed.stdout, /test checks::greets \.\.\. FAILED/);
            } finally {
              await writeFile(solutionPath, solution);
            }
            const harnessPath = join(
              courseRoot,
              exercise.runtimeOptions.harnessFile,
            );
            const harness = await readFile(harnessPath);
            const renamed = harness
              .toString("utf8")
              .replace("fn greets()", "fn renamed()");
            assert.notEqual(renamed, harness.toString("utf8"));
            try {
              await writeFile(harnessPath, renamed);
              const mismatched = run("/bin/sh", ["-c", verifier], checkout);
              assert.notEqual(mismatched.status, 0);
              assert.match(mismatched.stdout, /test checks::renamed \.\.\. ok/);
              assert.doesNotMatch(mismatched.stdout, /Verified solution:/);
            } finally {
              await writeFile(harnessPath, harness);
            }
          },
        );
      },
    );

    succeeded(
      run(
        process.execPath,
        [cli, "build", checkout, output, join(checkout, "registry.mjs")],
        checkout,
        { ...process.env, PATH: restrictedPath },
      ),
    );

    const hostedFiles = await bytes(output);
    assert.ok(hostedFiles.some(([name]) => name === "pagecraft.wasm"));
    assert.ok(hostedFiles.some(([name]) => name === "pagecraft-LICENSE.txt"));
    assert.ok(hostedFiles.some(([name]) => name === "THIRD-PARTY-NOTICES.txt"));
    assert.match(
      hostedFiles
        .find(([name]) => name === "pagecraft-LICENSE.txt")[1]
        .toString("utf8"),
      /MIT License/,
    );
    assert.match(
      hostedFiles
        .find(([name]) => name === "THIRD-PARTY-NOTICES.txt")[1]
        .toString("utf8"),
      /Package: @codemirror\//,
    );
    assertSeparatedNotices(
      JSON.parse(await readFile(join(output, "licenses.json"), "utf8")),
      apacheText,
    );
    const course = JSON.parse(
      await readFile(join(output, "course.json"), "utf8"),
    );
    assert.ok(
      course.chapters[0].blocks.some((block) => block.id === "even-sum"),
    );
    assert.ok(
      course.chapters[0].blocks.some((block) => block.id === "lab-one"),
    );

    const guidedCourse = join(temporary, "guided-course");
    const guidedOutput = join(temporary, "guided-hosted");
    await cp(resolve("tests/fixtures/guidance-course"), guidedCourse, {
      recursive: true,
    });
    succeeded(
      run(
        process.execPath,
        [
          cli,
          "build",
          guidedCourse,
          guidedOutput,
          join(checkout, "registry.mjs"),
        ],
        checkout,
        { ...process.env, PATH: restrictedPath },
      ),
    );
    const guidedBuilt = JSON.parse(
      await readFile(join(guidedOutput, "course.json"), "utf8"),
    );
    assert.equal(guidedBuilt.formatVersion, 2);
    const guidedExercise = guidedBuilt.chapters[0].blocks.find(
      (block) => block.id === "even-sum",
    );
    assert.deepEqual(
      guidedExercise.guidance.hints.map((hint) => hint.id),
      ["identify-input", "try-edge"],
    );
    assert.match(guidedExercise.guidance.solution.source, /sum_even/);
    assert.match(
      guidedExercise.guidance.solution.explanationHtml,
      /inclusive range/,
    );

    succeeded(
      run(
        process.execPath,
        [
          cli,
          "build",
          checkout,
          output,
          join(checkout, "registry.mjs"),
          "--standalone",
        ],
        checkout,
        { ...process.env, PATH: restrictedPath },
      ),
    );
    const standaloneFiles = await bytes(output);
    assert.deepEqual(
      standaloneFiles.map(([name]) => name),
      [".tutorial-workbench-generated.json", "index.html"],
    );
    const html = standaloneFiles
      .find(([name]) => name === "index.html")[1]
      .toString("utf8");
    assert.match(html, /Pagecraft contributors/);
    assert.match(html, /Package: @codemirror\//);
    const boot = html.match(
      /<script id="reader-boot" type="application\/json">([^<]+)<\/script>/,
    );
    assert.ok(boot, "standalone reader must contain its boot data");
    assertSeparatedNotices(JSON.parse(boot[1]).notices, apacheText);
    assert.doesNotMatch(html, /sourceMappingURL|node_modules|course\.json/);

    await t.test(
      "installed CLI preserves output on collisions and user edits",
      async () => {
        const before = await bytes(output);
        const reservedAliasRegistry = join(
          checkout,
          "reserved-alias-registry.mjs",
        );
        await writeFile(
          reservedAliasRegistry,
          [
            'import { rustPlaygroundAuthorModule } from "tutorial-workbench/modules/rust";',
            'import { pagecraftAuthorModule } from "tutorial-workbench/modules/pagecraft";',
            `export default [{ ...rustPlaygroundAuthorModule, assets: [{ outputName: "Reader.js", source: new URL("./vendor/${archiveName}", import.meta.url) }] }, pagecraftAuthorModule];`,
            "",
          ].join("\n"),
        );
        const invalidValidation = run(
          process.execPath,
          [cli, "validate", checkout, reservedAliasRegistry],
          checkout,
        );
        assert.notEqual(invalidValidation.status, 0);
        assert.match(
          invalidValidation.stderr,
          /duplicate browser asset.*Reader\.js/i,
        );
        assert.match(invalidValidation.stderr, /reader\.js/);
        for (const standalone of [false, true]) {
          const arguments_ = [
            cli,
            "build",
            checkout,
            output,
            reservedAliasRegistry,
          ];
          if (standalone) arguments_.push("--standalone");
          const invalidBuild = run(process.execPath, arguments_, checkout);
          assert.notEqual(invalidBuild.status, 0);
          assert.match(
            invalidBuild.stderr,
            /duplicate browser asset.*Reader\.js/i,
          );
          assert.match(invalidBuild.stderr, /reader\.js/);
          assert.deepEqual(await bytes(output), before);
        }

        const collisionRegistry = join(checkout, "collision-registry.mjs");
        await writeFile(
          collisionRegistry,
          [
            'import { rustPlaygroundAuthorModule } from "tutorial-workbench/modules/rust";',
            'import { pagecraftAuthorModule } from "tutorial-workbench/modules/pagecraft";',
            `export default [{ ...rustPlaygroundAuthorModule, assets: [{ outputName: "pagecraft.wasm", source: new URL("./vendor/${archiveName}", import.meta.url) }] }, pagecraftAuthorModule];`,
            "",
          ].join("\n"),
        );
        const collision = run(
          process.execPath,
          [cli, "build", checkout, output, collisionRegistry],
          checkout,
        );
        assert.notEqual(collision.status, 0);
        assert.match(
          collision.stderr,
          /duplicate browser asset.*pagecraft\.wasm/i,
        );
        assert.deepEqual(await bytes(output), before);

        await writeFile(
          join(output, "index.html"),
          `${html}\nchanged by author\n`,
        );
        const edited = await bytes(output);
        const modified = run(
          process.execPath,
          [cli, "build", checkout, output, join(checkout, "registry.mjs")],
          checkout,
        );
        assert.notEqual(modified.status, 0);
        assert.deepEqual(await bytes(output), edited);

        const owned = join(temporary, "author-output");
        await mkdir(owned);
        await writeFile(join(owned, "notes.txt"), "keep this file");
        const refused = run(
          process.execPath,
          [cli, "build", checkout, owned, join(checkout, "registry.mjs")],
          checkout,
        );
        assert.notEqual(refused.status, 0);
        assert.equal(
          await readFile(join(owned, "notes.txt"), "utf8"),
          "keep this file",
        );
      },
    );

    await t.test("installed CLI rejects invalid usage", () => {
      for (const arguments_ of [
        ["build"],
        ["serve"],
        ["build", checkout, output, "--standalone", "extra"],
      ]) {
        const result = run(process.execPath, [cli, ...arguments_], checkout);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /usage:/i);
      }
    });

    await t.test(
      "installed SQL and prose courses build without Rust tools",
      async () => {
        for (const [name, source, registry] of [
          [
            "sql",
            resolve("tests/fixtures/hosted-modules"),
            join(checkout, "registry.mjs"),
          ],
          ["prose", resolve("tests/fixtures/hosted-reader"), undefined],
        ]) {
          const courseRoot = join(temporary, `${name}-course`);
          await cp(source, courseRoot, { recursive: true });
          for (const standalone of [false, true]) {
            const selectedOutput = join(
              temporary,
              `${name}-${standalone ? "standalone" : "hosted"}`,
            );
            const arguments_ = [cli, "build", courseRoot, selectedOutput];
            if (registry) arguments_.push(registry);
            if (standalone) arguments_.push("--standalone");
            succeeded(
              run(process.execPath, arguments_, checkout, {
                ...process.env,
                PATH: restrictedPath,
              }),
            );
            const contents = (await bytes(selectedOutput))
              .filter(
                ([filename]) =>
                  filename === "index.html" || filename === "reader.js",
              )
              .map(([, content]) => content.toString("utf8"))
              .join("\n");
            assert.doesNotMatch(
              contents,
              /play\.rust-lang\.org|Rust Playground/,
            );
            if (name === "prose")
              assert.doesNotMatch(
                contents,
                /pagecraft\.wasm|Pagecraft session/,
              );
          }
        }
      },
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
