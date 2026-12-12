import { expect, test } from "playwright/test";

async function installStalledWorker(page) {
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    const stalledSource = `
      self.onmessage = (event) => {
        const message = event.data;
        if (message.type === "init") {
          self.postMessage({ version: 1, id: message.id, type: "ready" });
        } else if (message.type === "run") {
          new BroadcastChannel("pagecraft-stall-probe").postMessage("started");
          for (;;) {}
        }
      };
    `;
    const stalledUrl = URL.createObjectURL(
      new Blob([stalledSource], { type: "text/javascript" }),
    );
    const probe = { created: false, runPosted: 0, workerStarted: false, terminated: 0 };
    const channel = new BroadcastChannel("pagecraft-stall-probe");
    channel.onmessage = (event) => {
      if (event.data === "started") probe.workerStarted = true;
    };
    window.pagecraftWorkerProbe = probe;
    window.Worker = class extends NativeWorker {
      constructor(url, options) {
        const stalled = !probe.created;
        probe.created = true;
        super(stalled ? stalledUrl : url, options);
        this.stalled = stalled;
      }

      postMessage(message, transfer) {
        if (this.stalled && message.type === "run") probe.runPosted += 1;
        super.postMessage(message, transfer ?? []);
      }

      terminate() {
        if (this.stalled) probe.terminated += 1;
        super.terminate();
      }
    };
  });
}

async function openWithStalledWorker(page) {
  await installStalledWorker(page);
  await page.goto("/pagecraft-session.html");
  await expect.poll(() => page.evaluate(() => Boolean(window.pagecraftSession))).toBe(true);
}

async function startQueuedRuns(page) {
  await page.evaluate(() => {
    window.pagecraftSession.startLab("INSERT INTO users VALUES (8, 'Lin')");
    window.pagecraftSession.startPeer("SELECT * FROM users WHERE id = 8");
  });
  await expect.poll(() => page.evaluate(() => window.pagecraftWorkerProbe.runPosted)).toBe(1);
  await expect.poll(() => page.evaluate(() => window.pagecraftWorkerProbe.workerStarted)).toBe(true);
}

async function assertLostAndRecoverable(page) {
  await expect.poll(() => page.evaluate(() => window.pagecraftSession.settledRuns().length)).toBe(2);
  const results = await page.evaluate(() => window.pagecraftSession.settledRuns());
  expect(results.every((result) => result.kind !== "success")).toBe(true);
  expect(await page.evaluate(() => window.pagecraftWorkerProbe.runPosted)).toBe(1);
  expect(await page.evaluate(() => window.pagecraftWorkerProbe.terminated)).toBe(1);
  const snapshot = await page.evaluate(() => window.pagecraftSession.peerSnapshot());
  expect(snapshot.result).toBeNull();
  expect(`${snapshot.notice ?? ""} ${snapshot.error ?? ""}`).toMatch(/reset/i);

  const independent = await page.evaluate(() =>
    window.pagecraftSession.runOther("SELECT * FROM users WHERE id = 7"),
  );
  expect(independent.kind).toBe("success");
  expect(JSON.stringify(independent)).toContain("Ada");

  await page.evaluate(() => window.pagecraftSession.resetLab());
  const recovered = await page.evaluate(() =>
    window.pagecraftSession.runPeer("SELECT * FROM users WHERE id = 7"),
  );
  expect(recovered.kind).toBe("success");
  expect(JSON.stringify(recovered)).toContain("Ada");
}

test("Stop terminates a stalled session Worker and settles queued work without affecting another session", async ({ page }) => {
  await openWithStalledWorker(page);
  try {
    await startQueuedRuns(page);
    await page.evaluate(() => window.pagecraftSession.stopLab());
    await assertLostAndRecoverable(page);
  } finally {
    await page.evaluate(() => window.pagecraftSession?.dispose()).catch(() => {});
  }
});

test("workbench Stop cancels the shared Pagecraft Worker for both visible blocks", async ({ page }) => {
  await installStalledWorker(page);
  await page.goto("/pagecraft-example.html");
  try {
    const first = page.locator("#query-one");
    const second = page.locator("#query-two");
    await first.getByRole("button", { name: "Run query-one" }).click();
    await expect.poll(() => page.evaluate(() => window.pagecraftWorkerProbe.workerStarted)).toBe(true);
    await second.getByRole("button", { name: "Run query-two" }).click();
    await first.getByRole("button", { name: "Stop query-one" }).click();

    await expect.poll(() => page.evaluate(() => window.pagecraftWorkerProbe.terminated)).toBe(1);
    await expect(first.getByLabel("Pagecraft result query-one")).toContainText(/reset.*required/i);
    await expect(second.getByLabel("Pagecraft result query-two")).toContainText(/reset.*required/i);
  } finally {
    await page.close();
  }
});

test("five-second timeout terminates a stalled session Worker and settles queued work", async ({ page }) => {
  await page.clock.install();
  await openWithStalledWorker(page);
  try {
    await startQueuedRuns(page);
    await page.clock.fastForward(5001);
    await assertLostAndRecoverable(page);
    const kinds = await page.evaluate(() => window.pagecraftSession.settledRuns().map((result) => result.kind));
    expect(kinds).toContain("timeout");
  } finally {
    await page.evaluate(() => window.pagecraftSession?.dispose()).catch(() => {});
  }
});
