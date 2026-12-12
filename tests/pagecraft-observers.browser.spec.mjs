import { expect, test } from "playwright/test";

async function openWithThrowingObserver(page) {
  await page.goto("/pagecraft-session.html");
  await expect
    .poll(() => page.evaluate(() => Boolean(window.pagecraftSession)))
    .toBe(true);
  await page.evaluate(() => window.pagecraftSession.installThrowingObserver());
}

test("a throwing Pagecraft subscriber cannot report an installed replacement as failed or hide its notice", async ({
  page,
}) => {
  await openWithThrowingObserver(page);
  try {
    const inserted = await page.evaluate(() =>
      window.pagecraftSession.runLab("INSERT INTO users VALUES (8, 'Lin')"),
    );
    expect(inserted.kind).toBe("success");
    const replacement = await page.evaluate(async () => {
      try {
        await window.pagecraftSession.replaceBundled();
        return null;
      } catch (error) {
        return String(error);
      }
    });
    expect(replacement).toBeNull();
    expect(
      await page.evaluate(() => window.pagecraftSession.observerNotices()),
    ).toEqual(expect.arrayContaining([expect.stringMatching(/discarded/i)]));
    const seeded = await page.evaluate(() =>
      window.pagecraftSession.runPeer("SELECT * FROM users WHERE id = 7"),
    );
    const oldRow = await page.evaluate(() =>
      window.pagecraftSession.runLab("SELECT * FROM users WHERE id = 8"),
    );
    expect(seeded.kind).toBe("success");
    expect(JSON.stringify(seeded)).toContain("Ada");
    expect(JSON.stringify(oldRow)).not.toContain("Lin");
  } finally {
    await page
      .evaluate(() => window.pagecraftSession?.dispose())
      .catch(() => {});
    await page.close();
  }
});

test("a throwing Pagecraft subscriber cannot block Stop and Reset notices to another subscriber", async ({
  page,
}) => {
  await openWithThrowingObserver(page);
  try {
    const stopError = await page.evaluate(() => {
      try {
        window.pagecraftSession.stopLab();
        return null;
      } catch (error) {
        return String(error);
      }
    });
    expect(stopError).toBeNull();
    expect(
      await page.evaluate(() => window.pagecraftSession.observerNotices()),
    ).toEqual(
      expect.arrayContaining([expect.stringMatching(/reset.*required/i)]),
    );

    const resetError = await page.evaluate(async () => {
      try {
        await window.pagecraftSession.resetLab();
        return null;
      } catch (error) {
        return String(error);
      }
    });
    expect(resetError).toBeNull();
    expect(
      await page.evaluate(() => window.pagecraftSession.observerNotices()),
    ).toEqual(expect.arrayContaining([expect.stringMatching(/discarded/i)]));
    const seeded = await page.evaluate(() =>
      window.pagecraftSession.runPeer("SELECT * FROM users WHERE id = 7"),
    );
    expect(seeded.kind).toBe("success");
    expect(JSON.stringify(seeded)).toContain("Ada");
  } finally {
    await page
      .evaluate(() => window.pagecraftSession?.dispose())
      .catch(() => {});
    await page.close();
  }
});

for (const transition of ["stop", "reset"]) {
  test(`Pagecraft ${transition} triggered by a subscriber cannot send an older running snapshot afterward`, async ({
    page,
  }) => {
    await page.goto("/pagecraft-session.html");
    await expect
      .poll(() => page.evaluate(() => Boolean(window.pagecraftSession)))
      .toBe(true);
    await page.evaluate(
      (kind) =>
        window.pagecraftSession.installTransitionOnRunningObserver(kind),
      transition,
    );
    try {
      const interrupted = await page.evaluate(() =>
        window.pagecraftSession.runLab("SELECT * FROM users WHERE id = 7"),
      );
      expect(interrupted.kind).not.toBe("success");
      await page.evaluate(() =>
        window.pagecraftSession.awaitObserverTransition(),
      );
      const statuses = await page.evaluate(() =>
        window.pagecraftSession.observerStatuses(),
      );
      const newerStatus = transition === "stop" ? "error" : "resetting";
      const newerIndex = statuses.indexOf(newerStatus);
      expect(newerIndex, JSON.stringify(statuses)).toBeGreaterThanOrEqual(0);
      expect(statuses.slice(newerIndex + 1)).not.toContain("running");

      const snapshot = await page.evaluate(() =>
        window.pagecraftSession.peerSnapshot(),
      );
      expect(snapshot.status).toBe(transition === "stop" ? "error" : "ready");
      const independent = await page.evaluate(() =>
        window.pagecraftSession.runOther("SELECT * FROM users WHERE id = 7"),
      );
      expect(independent.kind).toBe("success");
    } finally {
      await page
        .evaluate(() => window.pagecraftSession?.dispose())
        .catch(() => {});
      await page.close();
    }
  });
}

for (const transition of ["stop", "reset", "replace"]) {
  test(`a disposed Pagecraft block receives no ${transition} notice after an earlier subscriber removes it`, async ({
    page,
  }) => {
    await page.goto("/pagecraft-session.html");
    await expect
      .poll(() => page.evaluate(() => Boolean(window.pagecraftSession)))
      .toBe(true);
    const seeded = await page.evaluate(() =>
      window.pagecraftSession.runLab("SELECT * FROM users WHERE id = 7"),
    );
    expect(seeded.kind).toBe("success");
    await page.evaluate(() =>
      window.pagecraftSession.installDisposingObserver(),
    );

    try {
      await page.evaluate((kind) => {
        if (kind === "stop") return window.pagecraftSession.stopViaLab();
        if (kind === "reset") return window.pagecraftSession.resetViaLab();
        return window.pagecraftSession.replaceViaLab();
      }, transition);
      expect(
        await page.evaluate(() =>
          window.pagecraftSession.disposedObserverNotices(),
        ),
      ).toEqual([]);
    } finally {
      await page
        .evaluate(() => window.pagecraftSession?.dispose())
        .catch(() => {});
      await page.close();
    }
  });
}
