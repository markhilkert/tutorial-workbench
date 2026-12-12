import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "playwright/test";

test("Pagecraft Worker rejects an over-limit ABI output before reading bytes and loses only that session", async ({
  page,
}) => {
  const bytes = await readFile(
    new URL("./fixtures/pagecraft-output-limit.wasm", import.meta.url),
  );
  const digest = createHash("sha256").update(bytes).digest("hex");
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    window.pagecraftAbiProbe = { terminated: 0 };
    window.Worker = class extends NativeWorker {
      terminate() {
        window.pagecraftAbiProbe.terminated += 1;
        super.terminate();
      }
    };
  });
  await page.goto("/pagecraft-session.html");
  await expect
    .poll(() => page.evaluate(() => Boolean(window.pagecraftSession)))
    .toBe(true);

  try {
    const observed = await page.evaluate(
      (asset) => window.pagecraftSession.probeOutputLimit(asset),
      { bytes: Array.from(bytes), digest },
    );
    expect(observed.settled).toHaveLength(2);
    expect(observed.settled[0].kind).not.toBe("success");
    expect(JSON.stringify(observed.settled[0])).toMatch(
      /output exceeds 1 MiB/i,
    );
    expect(observed.settled[1].kind).not.toBe("success");
    expect(observed.snapshot.result).toBeNull();
    expect(
      `${observed.snapshot.notice ?? ""} ${observed.snapshot.error ?? ""}`,
    ).toMatch(/reset.*required/i);
    expect(observed.afterLoss.kind).not.toBe("success");
    expect(JSON.stringify(observed.afterLoss)).toMatch(/reset.*required/i);
    expect(await page.evaluate(() => window.pagecraftAbiProbe.terminated)).toBe(
      1,
    );

    const independent = await page.evaluate(() =>
      window.pagecraftSession.runOther("SELECT * FROM users WHERE id = 7"),
    );
    expect(independent.kind).toBe("success");
    expect(JSON.stringify(independent)).toContain("Ada");
  } finally {
    await page
      .evaluate(() => window.pagecraftSession?.dispose())
      .catch(() => {});
    await page.close();
  }
});
