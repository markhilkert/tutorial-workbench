import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "playwright/test";

function browserModule(id) {
  return `export function createBrowserModule() {
    return {
      id: ${JSON.stringify(id)}, version: "1", frameworkApiVersion: 1,
      createCourse({ loadAssetBytes }) {
        return {
          mountBlock() {
            return {
              runtime: {
                languageId: "probe",
                async run() {
                  try {
                    const bytes = await loadAssetBytes("probe.bin");
                    return { kind: "success", stdout: "asset bytes: " + bytes.length };
                  } catch (error) {
                    return { kind: "runtime-error", details: error.message };
                  }
                },
              },
              dispose() {},
            };
          },
          dispose() {},
        };
      },
    };
  }`;
}

test("selected module assets stay scoped to their owner and missing bytes fail visibly", async ({
  page,
}) => {
  const temporary = await mkdtemp(join(tmpdir(), "standalone-asset-boundary-"));
  try {
    const courseRoot = join(temporary, "course");
    const registryRoot = join(temporary, "registry");
    const output = join(temporary, "output");
    await mkdir(courseRoot);
    await mkdir(registryRoot);
    await writeFile(join(courseRoot, "owner.txt"), "owner source");
    await writeFile(join(courseRoot, "borrower.txt"), "borrower source");
    await writeFile(join(registryRoot, "probe.bin"), Buffer.from([1, 2, 3, 4]));
    await writeFile(
      join(registryRoot, "owner-browser.mjs"),
      browserModule("owner"),
    );
    await writeFile(
      join(registryRoot, "borrower-browser.mjs"),
      browserModule("borrower"),
    );
    await writeFile(
      join(registryRoot, "registry.mjs"),
      `const moduleFor = (id) => ({
        id, version: "1", frameworkApiVersion: 1,
        runtimes: [{ language: "probe", runtime: id, supportsCheck: false }],
        browserEntry: new URL("./" + id + "-browser.mjs", import.meta.url),
        assets: id === "owner" ? [{ outputName: "probe.bin", source: new URL("./probe.bin", import.meta.url) }] : [],
        prepareBlock() { return {}; },
      });
      export default [moduleFor("owner"), moduleFor("borrower")];`,
    );
    await writeFile(
      join(courseRoot, "course.json"),
      JSON.stringify({
        formatVersion: 1,
        id: "asset-scope",
        revision: 1,
        title: "Asset scope",
        chapters: [
          {
            id: "one",
            title: "One",
            blocks: ["owner", "borrower"].map((id) => ({
              id: `${id}-block`,
              title: id,
              kind: "example",
              language: "probe",
              runtime: id,
              source: `${id}.txt`,
              runtimeOptions: {},
            })),
          },
        ],
      }),
    );
    const build = spawnSync(
      process.execPath,
      [
        "src/authoring/build.mjs",
        courseRoot,
        output,
        join(registryRoot, "registry.mjs"),
        "--standalone",
      ],
      { encoding: "utf8" },
    );
    expect(build.status, build.stderr || build.stdout).toBe(0);
    const url = pathToFileURL(join(output, "index.html")).href;
    await page.goto(`${url}#one/owner-block`);
    const owner = page.locator("#owner-block");
    const borrower = page.locator("#borrower-block");
    await owner.getByRole("button", { name: "Run owner-block" }).click();
    await expect(owner).toContainText("asset bytes: 4");
    await borrower.getByRole("button", { name: "Run borrower-block" }).click();
    await expect(borrower).toContainText(/not declared by module "borrower"/i);

    const originalHtml = await readFile(join(output, "index.html"), "utf8");
    const match = originalHtml.match(
      /<script id="reader-boot" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(match).not.toBeNull();
    const boot = JSON.parse(match[1]);
    delete boot.assets.owner["probe.bin"];
    const missingOutput = join(temporary, "missing");
    await mkdir(missingOutput);
    await writeFile(
      join(missingOutput, "index.html"),
      originalHtml.replace(match[1], JSON.stringify(boot)),
    );
    await page.goto(
      `${pathToFileURL(join(missingOutput, "index.html")).href}#one/owner-block`,
    );
    const ownerWithoutBytes = page.locator("#owner-block");
    await ownerWithoutBytes
      .getByRole("button", { name: "Run owner-block" })
      .click();
    await expect(ownerWithoutBytes).toContainText(
      /embedded browser asset.*missing/i,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
