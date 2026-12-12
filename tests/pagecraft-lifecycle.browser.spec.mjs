import { expect, test } from "playwright/test";

test("shared Pagecraft session survives a block release and Reset restores seed for every subscriber", async ({ page }) => {
  await page.goto("/pagecraft-session.html");
  await expect.poll(() => page.evaluate(() => Boolean(window.pagecraftSession))).toBe(true);

  const inserted = await page.evaluate(() =>
    window.pagecraftSession.runLab("INSERT INTO users VALUES (8, 'Lin')"),
  );
  expect(inserted.kind).toBe("success");
  const formerEvents = await page.evaluate(() => window.pagecraftSession.releaseLab());

  const survivor = await page.evaluate(() =>
    window.pagecraftSession.runPeer("SELECT * FROM users WHERE id = 8"),
  );
  expect(survivor.kind).toBe("success");
  expect(JSON.stringify(survivor)).toContain("Lin");
  expect(await page.evaluate(() => window.pagecraftSession.formerEvents())).toBe(formerEvents);

  await page.evaluate(() => window.pagecraftSession.remountLab());
  const remounted = await page.evaluate(() =>
    window.pagecraftSession.runRemounted("SELECT * FROM users WHERE id = 8"),
  );
  expect(remounted.kind).toBe("success");
  expect(JSON.stringify(remounted)).toContain("Lin");

  await page.evaluate(() => window.pagecraftSession.resetLab());
  const afterReset = await page.evaluate(() => window.pagecraftSession.peerSnapshot());
  expect(afterReset.result).toBeNull();
  await expect(page.getByLabel("Pagecraft result peer")).toContainText(/discarded/i);
  await expect(page.getByLabel("Pagecraft result peer")).not.toContainText("Lin");
  const missingLin = await page.evaluate(() =>
    window.pagecraftSession.runPeer("SELECT * FROM users WHERE id = 8"),
  );
  expect(missingLin.kind).toBe("success");
  expect(JSON.stringify(missingLin)).not.toContain("Lin");
  const restoredAda = await page.evaluate(() =>
    window.pagecraftSession.runRemounted("SELECT * FROM users WHERE id = 7"),
  );
  expect(restoredAda.kind).toBe("success");
  expect(JSON.stringify(restoredAda)).toContain("Ada");
});

test("Pagecraft labels retained page bytes as previous until a held query settles and clears them on reset", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      postMessage(...arguments_) {
        const [message] = arguments_;
        const send = () =>
          NativeWorker.prototype.postMessage.apply(this, arguments_);
        if (message?.type === "run" && window.holdNextPagecraftRun) {
          window.holdNextPagecraftRun = false;
          window.releasePagecraftRun = send;
          return;
        }
        return send();
      }
    };
  });
  await page.goto("/pagecraft-session.html");
  await expect
    .poll(() => page.evaluate(() => Boolean(window.pagecraftSession)))
    .toBe(true);

  const initial = await page.evaluate(() =>
    window.pagecraftSession.runPeer("SELECT * FROM users WHERE id = 7"),
  );
  expect(initial.kind).toBe("success");
  const result = page.getByLabel("Pagecraft result peer");
  const inspection = result.getByRole("region", {
    name: "Pagecraft page inspection",
  });
  await expect(inspection).toContainText("Page 1 of 1");

  await page.evaluate(() => {
    window.holdNextPagecraftRun = true;
    window.pagecraftSession.startPeer("SELECT * FROM users WHERE id = 8");
  });
  await expect
    .poll(() => page.evaluate(() => typeof window.releasePagecraftRun))
    .toBe("function");
  await expect(result).toContainText("Previous query result");
  await expect(inspection).toContainText("07 00 00 00 03 00 41 64 61");

  await page.evaluate(() => window.releasePagecraftRun());
  await expect
    .poll(() =>
      page.evaluate(() => window.pagecraftSession.settledRuns().length),
    )
    .toBe(1);
  await expect(result).not.toContainText("Previous query result");
  await expect(inspection).toContainText("Page 1 of 1");

  await page.evaluate(() => window.pagecraftSession.resetLab());
  await expect(inspection).toHaveCount(0);
  await expect(result).toContainText("discarded");
});
