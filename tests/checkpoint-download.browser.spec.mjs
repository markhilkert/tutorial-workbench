import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "playwright/test";
import { downloadCourseBackup } from "./reader-test-helpers.mjs";

const payload = Buffer.from([0, 255, 60, 104, 49, 62, 33, 60, 47, 104, 49, 62]);
const checkpointLimit = 16 * 1024 * 1024;
const verifiedSource =
  "pub fn sum_even(limit: u32) -> u32 { (0..=limit).filter(|n| n % 2 == 0).sum() }";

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

test("checkpoint-only course downloads exact opaque bytes in hosted and moved standalone readers", async ({
  page,
}) => {
  const temporary = await mkdtemp(join(tmpdir(), "checkpoint-download-"));
  let server;
  try {
    const course = join(temporary, "course");
    const hosted = join(temporary, "hosted");
    const standalone = join(temporary, "standalone");
    const moved = join(temporary, "moved");
    await mkdir(course);
    await writeFile(
      join(course, "course.json"),
      JSON.stringify({
        formatVersion: 3,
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
                title: "Download <row codec>",
                instructions: "checkpoint.md",
                file: "row-codec.html",
              },
            ],
          },
          {
            id: "later",
            title: "Later",
            blocks: [{ id: "next", kind: "prose", file: "next.md" }],
          },
        ],
      }),
    );
    await writeFile(
      join(course, "checkpoint.md"),
      "Keep these **exact bytes**.\n",
    );
    await writeFile(join(course, "next.md"), "# Another chapter\n");
    await writeFile(join(course, "row-codec.html"), payload);

    const hostedBuild = build(course, hosted);
    expect(hostedBuild.status, hostedBuild.stderr || hostedBuild.stdout).toBe(
      0,
    );
    const standaloneBuild = build(course, standalone, true);
    expect(
      standaloneBuild.status,
      standaloneBuild.stderr || standaloneBuild.stdout,
    ).toBe(0);
    await mkdir(moved);
    await copyFile(join(standalone, "index.html"), join(moved, "index.html"));
    expect(await readdir(moved)).toEqual(["index.html"]);

    server = createServer(async (request, response) => {
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      const filename = resolve(
        hosted,
        `.${pathname === "/" ? "/index.html" : pathname}`,
      );
      if (!filename.startsWith(`${hosted}${sep}`)) {
        response.writeHead(404).end("not found");
        return;
      }
      try {
        const body = await readFile(filename);
        const type =
          {
            ".html": "text/html",
            ".js": "text/javascript",
            ".css": "text/css",
          }[extname(filename)] ?? "application/octet-stream";
        response.writeHead(200, { "content-type": type }).end(body);
      } catch {
        response.writeHead(404).end("not found");
      }
    });
    await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
    await page.clock.install();
    await page.addInitScript(() => {
      const active = new Set();
      const create = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        const url = create(blob);
        if (blob.type === "application/octet-stream") active.add(url);
        return url;
      };
      URL.revokeObjectURL = (url) => {
        active.delete(url);
        revoke(url);
      };
      window.activeCheckpointDownloadUrls = () => active.size;
    });

    for (const url of [
      `http://127.0.0.1:${server.address().port}/index.html#basics/row-codec`,
      `${pathToFileURL(join(moved, "index.html")).href}#basics/row-codec`,
    ]) {
      await page.goto(url);
      await expect(
        page.getByRole("heading", { name: "Checkpoint course" }),
      ).toBeVisible();
      const checkpoint = page.locator("#row-codec");
      await expect(checkpoint).toContainText("Download <row codec>");
      await expect(checkpoint.locator("strong")).toContainText("exact bytes");
      await expect(checkpoint).toContainText("row-codec.html");
      await expect(checkpoint).toContainText(`${payload.length} bytes`);
      async function downloadCheckpoint() {
        const downloadEvent = page.waitForEvent("download");
        await checkpoint.getByRole("button", { name: /Download/ }).click();
        const download = await downloadEvent;
        expect(download.suggestedFilename()).toBe("row-codec.html");
        expect(await readFile(await download.path())).toEqual(payload);
      }
      await downloadCheckpoint();
      await downloadCheckpoint();
      await page.evaluate(() => {
        location.hash = "#later/next";
      });
      await expect(page.locator("#next")).toBeVisible();
      await page.evaluate(() => {
        location.hash = "#basics/row-codec";
      });
      await expect(checkpoint).toBeVisible();
      await downloadCheckpoint();
      expect(
        await page.evaluate(() => window.activeCheckpointDownloadUrls()),
      ).toBeLessThanOrEqual(1);
      await page.clock.fastForward(60_001);
      expect(
        await page.evaluate(() => window.activeCheckpointDownloadUrls()),
      ).toBe(0);
      await downloadCheckpoint();
      expect(
        await page.evaluate(() => window.activeCheckpointDownloadUrls()),
      ).toBe(1);
      await page.evaluate(() => {
        const persisted = new Event("pagehide");
        Object.defineProperty(persisted, "persisted", { value: true });
        window.dispatchEvent(persisted);
      });
      expect(
        await page.evaluate(() => window.activeCheckpointDownloadUrls()),
      ).toBe(1);
      await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
      expect(
        await page.evaluate(() => window.activeCheckpointDownloadUrls()),
      ).toBe(0);
      await expect(
        page.getByRole("heading", { name: "Checkpoint course" }),
      ).toBeVisible();
    }
  } finally {
    if (server) await new Promise((closed) => server.close(closed));
    await rm(temporary, { recursive: true, force: true });
  }
});

test("a moved standalone reader downloads the full 16 MiB checkpoint boundary", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const temporary = await mkdtemp(join(tmpdir(), "checkpoint-boundary-"));
  try {
    const course = join(temporary, "course");
    const output = join(temporary, "output");
    const moved = join(temporary, "moved");
    await mkdir(course);
    const bytes = Buffer.alloc(checkpointLimit, 0xa5);
    await writeFile(join(course, "payload.bin"), bytes);
    await writeFile(join(course, "instructions.md"), "Save this payload.\n");
    await writeFile(
      join(course, "course.json"),
      JSON.stringify({
        formatVersion: 3,
        id: "checkpoint-boundary",
        revision: 1,
        title: "Boundary checkpoint",
        chapters: [
          {
            id: "basics",
            title: "Basics",
            blocks: [
              {
                id: "payload",
                kind: "checkpoint",
                title: "Download payload",
                instructions: "instructions.md",
                file: "payload.bin",
              },
            ],
          },
        ],
      }),
    );
    const built = build(course, output, true);
    expect(built.status, built.stderr || built.stdout).toBe(0);
    await mkdir(moved);
    await copyFile(join(output, "index.html"), join(moved, "index.html"));
    expect(await readdir(moved)).toEqual(["index.html"]);
    await page.goto(
      `${pathToFileURL(join(moved, "index.html")).href}#basics/payload`,
    );
    await expect(page.locator("#payload")).toContainText(
      `${checkpointLimit} bytes`,
    );
    const downloadEvent = page.waitForEvent("download");
    await page
      .locator("#payload")
      .getByRole("button", { name: /Download/ })
      .click();
    const downloaded = await readFile(await (await downloadEvent).path());
    expect(downloaded.byteLength).toBe(checkpointLimit);
    expect(createHash("sha256").update(downloaded).digest("hex")).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("downloading a checkpoint preserves neighboring verified code and revealed guidance", async ({
  page,
}) => {
  const temporary = await mkdtemp(join(tmpdir(), "checkpoint-state-"));
  let server;
  try {
    const course = join(temporary, "course");
    const output = join(temporary, "output");
    const fixture = resolve("tests/fixtures/guidance-course");
    await cp(fixture, course, { recursive: true });
    const manifestPath = join(course, "course.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.formatVersion = 3;
    manifest.chapters[0].blocks.push({
      id: "row-codec",
      kind: "checkpoint",
      title: "Download row codec",
      instructions: "checkpoint.md",
      file: "row-codec.bin",
    });
    await writeFile(manifestPath, JSON.stringify(manifest));
    await writeFile(join(course, "checkpoint.md"), "Keep the result.\n");
    await writeFile(join(course, "row-codec.bin"), payload);
    const built = spawnSync(
      process.execPath,
      [
        "src/authoring/build.mjs",
        course,
        output,
        join(fixture, "registry.mjs"),
      ],
      { encoding: "utf8" },
    );
    expect(built.status, built.stderr || built.stdout).toBe(0);

    server = createServer(async (request, response) => {
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      const filename = resolve(
        output,
        `.${pathname === "/" ? "/index.html" : pathname}`,
      );
      if (!filename.startsWith(`${output}${sep}`)) {
        response.writeHead(404).end("not found");
        return;
      }
      try {
        const body = await readFile(filename);
        const type =
          {
            ".html": "text/html",
            ".js": "text/javascript",
            ".css": "text/css",
          }[extname(filename)] ?? "application/octet-stream";
        response.writeHead(200, { "content-type": type }).end(body);
      } catch {
        response.writeHead(404).end("not found");
      }
    });
    await new Promise((ready) => server.listen(0, "127.0.0.1", ready));

    const runtimeRequests = [];
    await page.route("https://play.rust-lang.org/**", async (route) => {
      runtimeRequests.push(route.request());
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          exitDetail: "exit code: 0",
          stdout:
            "running 2 tests\ntest checks::zero ... ok\ntest checks::six ... ok\n\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\nrunning 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
          stderr: "",
        }),
      });
    });
    await page.goto(
      `http://127.0.0.1:${server.address().port}/index.html#basics/even-sum`,
    );
    const exercise = page.locator("#even-sum");
    await exercise.getByRole("textbox").fill(verifiedSource);
    await exercise.getByRole("button", { name: "Check even-sum" }).click();
    await expect(exercise).toContainText("Current source verified.");
    await expect(exercise.getByLabel("Save status even-sum")).toContainText(
      "Saved in this browser",
    );
    await exercise
      .getByRole("button", { name: /Reveal hint.*Identify the input/i })
      .click();
    await expect(exercise.locator(".guidance-status")).toContainText(
      "saved in this browser",
    );
    const backupBefore = await downloadCourseBackup(page);

    const checkpoint = page.locator("#row-codec");
    const fileDownloadEvent = page.waitForEvent("download");
    await checkpoint.getByRole("button", { name: /Download/ }).click();
    expect(await readFile(await (await fileDownloadEvent).path())).toEqual(
      payload,
    );
    await expect(exercise).toContainText("Current source verified.");
    await expect(exercise.getByRole("textbox")).toContainText(verifiedSource);
    expect(runtimeRequests).toHaveLength(1);
    const backupAfter = await downloadCourseBackup(page);
    expect(backupAfter).toEqual(backupBefore);
  } finally {
    if (server) await new Promise((closed) => server.close(closed));
    await rm(temporary, { recursive: true, force: true });
  }
});
