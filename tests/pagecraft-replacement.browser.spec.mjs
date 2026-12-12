import { expect, test } from "playwright/test";

async function openWithHungCandidate(page) {
  await page.clock.install();
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    const stalledSource = `
      self.onmessage = (event) => {
        if (event.data.type === "init") {
          new BroadcastChannel("pagecraft-candidate-probe").postMessage("started");
          for (;;) {}
        }
      };
    `;
    const stalledUrl = URL.createObjectURL(
      new Blob([stalledSource], { type: "text/javascript" }),
    );
    const probe = { count: 0, started: false, terminated: 0 };
    const channel = new BroadcastChannel("pagecraft-candidate-probe");
    channel.onmessage = (event) => {
      if (event.data === "started") probe.started = true;
    };
    window.pagecraftCandidateProbe = probe;
    window.Worker = class extends NativeWorker {
      constructor(url, options) {
        probe.count += 1;
        const candidate = probe.count === 2;
        super(candidate ? stalledUrl : url, options);
        this.candidate = candidate;
      }

      terminate() {
        if (this.candidate) probe.terminated += 1;
        super.terminate();
      }
    };
  });
  await page.goto("/pagecraft-session.html");
  await expect.poll(() => page.evaluate(() => Boolean(window.pagecraftSession))).toBe(true);
  const inserted = await page.evaluate(() =>
    window.pagecraftSession.runLab("INSERT INTO users VALUES (8, 'Lin')"),
  );
  expect(inserted.kind).toBe("success");
}

test("failed Pagecraft candidate preserves active rows and successful replacement discloses fresh seed", async ({ page }) => {
  await page.goto("/pagecraft-session.html");
  await expect.poll(() => page.evaluate(() => Boolean(window.pagecraftSession))).toBe(true);

  const insert = await page.evaluate(() =>
    window.pagecraftSession.runLab("INSERT INTO users VALUES (8, 'Lin')"),
  );
  expect(insert.kind).toBe("success");

  const failure = await page.evaluate(async () => {
    try {
      await window.pagecraftSession.replaceMissingExports();
      return null;
    } catch (error) {
      return String(error);
    }
  });
  expect(failure).toMatch(/export/i);
  const afterFailure = await page.evaluate(() =>
    window.pagecraftSession.runPeer("SELECT * FROM users WHERE id = 8"),
  );
  expect(afterFailure.kind).toBe("success");
  expect(JSON.stringify(afterFailure)).toContain("Lin");

  await page.evaluate(() => window.pagecraftSession.replaceBundled());
  await expect(page.getByLabel("Pagecraft result peer")).toContainText(/discarded/i);
  await expect(page.getByLabel("Pagecraft result peer")).not.toContainText("Lin");
  const missingLin = await page.evaluate(() =>
    window.pagecraftSession.runLab("SELECT * FROM users WHERE id = 8"),
  );
  expect(missingLin.kind).toBe("success");
  expect(JSON.stringify(missingLin)).not.toContain("Lin");
  const seededAda = await page.evaluate(() =>
    window.pagecraftSession.runPeer("SELECT * FROM users WHERE id = 7"),
  );
  expect(seededAda.kind).toBe("success");
  expect(JSON.stringify(seededAda)).toContain("Ada");
});

test("successful Pagecraft replacement updates the declared engine identity for new attachments", async ({ page }) => {
  await page.goto("/pagecraft-session.html");
  await expect.poll(() => page.evaluate(() => Boolean(window.pagecraftSession))).toBe(true);
  const insert = await page.evaluate(() =>
    window.pagecraftSession.runLab("INSERT INTO users VALUES (8, 'Lin')"),
  );
  expect(insert.kind).toBe("success");

  const digest = await page.evaluate(() => window.pagecraftSession.replaceCompatibleVariant());
  expect(digest).toMatch(/^[a-f0-9]{64}$/);
  await expect(page.getByLabel("Pagecraft result peer")).toContainText(/discarded/i);
  const missingOldRow = await page.evaluate(() =>
    window.pagecraftSession.runLab("SELECT * FROM users WHERE id = 8"),
  );
  const seedRow = await page.evaluate(() =>
    window.pagecraftSession.runPeer("SELECT * FROM users WHERE id = 7"),
  );
  expect(JSON.stringify(missingOldRow)).not.toContain("Lin");
  expect(JSON.stringify(seedRow)).toContain("Ada");

  const oldAttach = await page.evaluate(() => {
    try {
      window.pagecraftSession.attachOldEngine();
      return null;
    } catch (error) {
      return String(error);
    }
  });
  expect(oldAttach).toMatch(/different configuration/i);
  await page.evaluate(() => window.pagecraftSession.attachVariantEngine());
});

test("a hung candidate is bounded in a separate Worker while the active database remains usable", async ({ page }) => {
  await openWithHungCandidate(page);
  try {
    await page.evaluate(() => window.pagecraftSession.startBundledReplacement());
    await expect.poll(() => page.evaluate(() => window.pagecraftCandidateProbe.started)).toBe(true);

    const duringValidation = await page.evaluate(() =>
      window.pagecraftSession.runLab("SELECT * FROM users WHERE id = 8"),
    );
    expect(duringValidation.kind).toBe("success");
    expect(JSON.stringify(duringValidation)).toContain("Lin");

    await page.clock.fastForward(5001);
    await expect.poll(() => page.evaluate(() => window.pagecraftSession.replacementOutcomes().length)).toBe(1);
    const outcome = await page.evaluate(() => window.pagecraftSession.replacementOutcomes()[0]);
    expect(outcome.kind).toBe("failure");
    expect(await page.evaluate(() => window.pagecraftCandidateProbe.terminated)).toBe(1);

    const afterFailure = await page.evaluate(() =>
      window.pagecraftSession.runPeer("SELECT * FROM users WHERE id = 8"),
    );
    expect(afterFailure.kind).toBe("success");
    expect(JSON.stringify(afterFailure)).toContain("Lin");
  } finally {
    await page.evaluate(() => window.pagecraftSession?.dispose()).catch(() => {});
    await page.close();
  }
});

test("Reset supersedes a pending candidate so it cannot later install", async ({ page }) => {
  await openWithHungCandidate(page);
  try {
    await page.evaluate(() => window.pagecraftSession.startBundledReplacement());
    await expect.poll(() => page.evaluate(() => window.pagecraftCandidateProbe.started)).toBe(true);
    await page.evaluate(() => window.pagecraftSession.resetLab());
    await expect.poll(() => page.evaluate(() => window.pagecraftSession.replacementOutcomes().length)).toBe(1);
    expect(await page.evaluate(() => window.pagecraftSession.replacementOutcomes()[0].kind)).toBe("failure");
    expect(await page.evaluate(() => window.pagecraftCandidateProbe.terminated)).toBe(1);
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
    await page.evaluate(() => window.pagecraftSession?.dispose()).catch(() => {});
    await page.close();
  }
});
