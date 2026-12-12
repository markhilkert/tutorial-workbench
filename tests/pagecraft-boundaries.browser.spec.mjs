import { expect, test } from "playwright/test";

test("Pagecraft rejects invalid seed and over-limit UTF-8 input before mutation while SQL errors leave the session usable", async ({ page }) => {
  await page.goto("/pagecraft-session.html");
  await expect.poll(() => page.evaluate(() => Boolean(window.pagecraftSession))).toBe(true);

  const overLimit = await page.evaluate(() =>
    window.pagecraftSession.runLab("é".repeat(32769)),
  );
  expect(overLimit.kind).not.toBe("success");
  expect(JSON.stringify(overLimit)).toMatch(/64 KiB/i);

  const sqlError = await page.evaluate(() =>
    window.pagecraftSession.runLab("SELECT * FROM secrets"),
  );
  expect(sqlError.kind).not.toBe("success");
  const stillSeeded = await page.evaluate(() =>
    window.pagecraftSession.runPeer("SELECT * FROM users WHERE id = 7"),
  );
  expect(stillSeeded.kind).toBe("success");
  expect(JSON.stringify(stillSeeded)).toContain("Ada");

  const invalidSeed = await page.evaluate(() => {
    try {
      window.pagecraftSession.attachDuplicateSeed();
      return null;
    } catch (error) {
      return String(error);
    }
  });
  expect(invalidSeed).toBeTruthy();
});

async function openWithFaultWorker(page, fault) {
  await page.addInitScript((faultKind) => {
    const NativeWorker = window.Worker;
    const source = `
      const fault = ${JSON.stringify(faultKind)};
      self.onmessage = (event) => {
        const message = event.data;
        if (message.type === "init") {
          self.postMessage({ version: 1, id: message.id, type: "ready" });
        } else if (message.type === "run") {
          if (fault === "schema") {
            self.postMessage({ version: 1, id: message.id, type: "result", result: { ok: true } });
          } else if (fault === "protocol") {
            self.postMessage({ version: 2, id: message.id, type: "result", result: {} });
          } else {
            self.postMessage({ version: 1, id: message.id, type: "error", error: "Pagecraft output exceeds 1 MiB.", fatal: true });
          }
        }
      };
    `;
    const faultUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const probe = { created: false, terminated: 0 };
    window.pagecraftFaultProbe = probe;
    window.Worker = class extends NativeWorker {
      constructor(url, options) {
        const faulted = !probe.created;
        probe.created = true;
        super(faulted ? faultUrl : url, options);
        this.faulted = faulted;
      }

      terminate() {
        if (this.faulted) probe.terminated += 1;
        super.terminate();
      }
    };
  }, fault);
  await page.goto("/pagecraft-session.html");
  await expect.poll(() => page.evaluate(() => Boolean(window.pagecraftSession))).toBe(true);
}

for (const fault of ["schema", "protocol", "overflow"]) {
  test(`Pagecraft ${fault} failure loses only the affected session until Reset`, async ({ page }) => {
    await openWithFaultWorker(page, fault);
    try {
      const failed = await page.evaluate(() =>
        window.pagecraftSession.runLab("SELECT * FROM users WHERE id = 7"),
      );
      expect(failed.kind).not.toBe("success");
      const snapshot = await page.evaluate(() => window.pagecraftSession.peerSnapshot());
      expect(snapshot.result).toBeNull();
      expect(`${snapshot.notice ?? ""} ${snapshot.error ?? ""}`).toMatch(/reset.*required/i);
      expect(await page.evaluate(() => window.pagecraftFaultProbe.terminated)).toBe(1);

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
    } finally {
      await page.evaluate(() => window.pagecraftSession?.dispose()).catch(() => {});
      await page.close();
    }
  });
}
