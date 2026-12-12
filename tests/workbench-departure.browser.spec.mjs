import { test, expect } from "playwright/test";

const editorText = (editor) =>
  editor.evaluate((element) =>
    element instanceof HTMLTextAreaElement
      ? element.value
      : element.textContent,
  );

async function loadDraft(page, courseId) {
  return page.evaluate(async (id) => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft(id, "first");
    } finally {
      store.close();
    }
  }, courseId);
}

async function seedDraft(page, courseId, source, verification) {
  const outcome = await page.evaluate(
    async ({ id, source, verification }) => {
      const store = await window.demo.newStore();
      try {
        return await store.saveDraft({
          courseId: id,
          courseRevision: 1,
          blockId: "first",
          exerciseRevision: 1,
          source,
          expectedRevision: 0,
          ...(verification ? { verification } : {}),
        });
      } finally {
        store.close();
      }
    },
    { id: courseId, source, verification },
  );
  expect(outcome.status).toBe("saved");
}

test("departure preserves the latest edit beyond an earlier held save", async ({
  page,
}) => {
  await page.goto("/?course=departure-held-save");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  const editor = page.getByRole("textbox", { name: "Source first" });
  await page.evaluate(() => window.demo.pauseNextSave());
  await editor.fill("source A");
  await expect
    .poll(() => page.evaluate(() => window.demo.savePaused()))
    .toBe(true);

  await editor.fill("source B");
  await page.evaluate(() => {
    window.departure = { settled: false };
    void window.demo.prepareDeparture("first").then((receipt) => {
      window.departure = { settled: true, status: receipt.status };
    });
  });
  expect(await page.evaluate(() => window.departure.settled)).toBe(false);

  await page.evaluate(() => window.demo.releaseSave());
  await expect
    .poll(() => page.evaluate(() => window.departure))
    .toMatchObject({ settled: true, status: "saved" });

  await page.evaluate(() => window.demo.dispose("first"));
  const stored = await page.evaluate(async () => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft("departure-held-save", "first");
    } finally {
      store.close();
    }
  });
  expect(stored?.source).toBe("source B");
});

test("a departure receipt invalidates after source returns to identical bytes", async ({
  page,
}) => {
  await page.goto("/?course=departure-receipt-aba");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  const editor = page.getByRole("textbox", { name: "Source first" });
  await page.evaluate(async () => {
    window.departureReceipt = await window.demo.prepareDeparture("first");
  });
  expect(await page.evaluate(() => window.departureReceipt.status)).toBe(
    "saved",
  );
  expect(await page.evaluate(() => window.departureReceipt.isCurrent())).toBe(
    true,
  );

  await editor.fill("changed");
  await editor.fill("one");
  expect(await page.evaluate(() => window.departureReceipt.isCurrent())).toBe(
    false,
  );
  expect(
    (await page.evaluate(() => window.demo.prepareDeparture("first"))).status,
  ).toBe("saved");
});

test("a departure receipt invalidates after accepted Check evidence", async ({
  page,
}) => {
  await page.goto("/?course=departure-receipt-check");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  await page.evaluate(async () => {
    window.departureReceipt = await window.demo.prepareDeparture("first");
  });
  expect(await page.evaluate(() => window.departureReceipt.isCurrent())).toBe(
    true,
  );

  const first = page.getByRole("group", { name: "first workbench" });
  await first.getByRole("button", { name: "Check first" }).click();
  await expect
    .poll(() => page.evaluate(() => window.demo.pending()))
    .toContainEqual({ blockId: "first", action: "check", source: "one" });
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      stdout: "passed",
      verification: {
        passed: true,
        source: "one",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "new-pass",
      },
    }),
  );
  await expect(first).toContainText(/current source verified/i);
  expect(await page.evaluate(() => window.departureReceipt.isCurrent())).toBe(
    false,
  );
});

test("departure saves an untouched starter with no prior record", async ({
  page,
}) => {
  const courseId = "departure-untouched-starter";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  expect(
    await page.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("saved");
  const stored = await page.evaluate(async (id) => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft(id, "first");
    } finally {
      store.close();
    }
  }, courseId);
  expect(stored?.source).toBe("one");
});

test("departure drains a pending edit before its debounce runs", async ({
  page,
}) => {
  const courseId = "departure-pending-debounce";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  await page.getByRole("textbox", { name: "Source first" }).fill("edited now");
  expect(
    await page.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("saved");
  const stored = await page.evaluate(async (id) => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft(id, "first");
    } finally {
      store.close();
    }
  }, courseId);
  expect(stored?.source).toBe("edited now");
});

test("failed storage leaves departure unavailable and the editor recoverable", async ({
  page,
}) => {
  await page.goto("/?course=departure-write-failure");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  const first = page.getByRole("group", { name: "first workbench" });
  const editor = first.getByRole("textbox", { name: "Source first" });
  await page.evaluate(() => window.demo.failNextIndexedDBPut());
  await editor.fill("draft before failure");
  expect(
    await page.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("unavailable");
  await editor.fill("still editable");
  await expect.poll(() => editorText(editor)).toBe("still editable");

  const download = page.waitForEvent("download");
  await first.getByRole("button", { name: "Export backup for first" }).click();
  await download;
  await expect(first.getByLabel("Backup status first")).toContainText(
    "Current-draft recovery downloaded",
  );
});

test("failed idle confirmation does not leave a false saved status", async ({
  page,
}) => {
  await page.goto("/?course=departure-confirmation-failure");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  expect(
    await page.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("saved");

  const first = page.getByRole("group", { name: "first workbench" });
  await page.evaluate(() => window.demo.failNextLoad());
  expect(
    await page.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("unavailable");
  await expect(first.getByLabel("Save status first")).not.toContainText(
    "Saved in this browser",
  );
  const editor = first.getByRole("textbox", { name: "Source first" });
  await editor.fill("still editable");
  await expect.poll(() => editorText(editor)).toBe("still editable");
  const download = page.waitForEvent("download");
  await first.getByRole("button", { name: "Export backup for first" }).click();
  await download;
});

test("invalid idle confirmation does not leave a false saved status", async ({
  page,
}) => {
  await page.goto("/?course=departure-invalid-confirmation");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  expect(
    await page.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("saved");

  const first = page.getByRole("group", { name: "first workbench" });
  await page.evaluate(() => window.demo.returnInvalidNextLoad());
  expect(
    await page.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("unavailable");
  await expect(first.getByLabel("Save status first")).not.toContainText(
    "Saved in this browser",
  );
  const editor = first.getByRole("textbox", { name: "Source first" });
  await editor.fill("still editable");
  await expect.poll(() => editorText(editor)).toBe("still editable");
  const download = page.waitForEvent("download");
  await first.getByRole("button", { name: "Export backup for first" }).click();
  await download;
});

for (const mode of ["getter", "bigint"]) {
  test(`malformed ${mode} evidence cannot leave idle departure ready and saved`, async ({
    page,
  }) => {
    const courseId = `departure-malformed-${mode}-evidence`;
    await page.goto(`/?course=${courseId}`);
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
    await seedDraft(page, courseId, "one", {
      passed: true,
      source: "one",
      exerciseRevision: 1,
      checkRevision: 1,
      executionKey: "synthetic-v1",
      evidence: { accepted: true },
    });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
    expect(
      await page.evaluate(
        async () => (await window.demo.prepareDeparture("first")).status,
      ),
    ).toBe("saved");

    await page.evaluate(
      (kind) => window.demo.corruptNextLoadedEvidence(kind),
      mode,
    );
    expect(
      await page.evaluate(
        async () => (await window.demo.prepareDeparture("first")).status,
      ),
    ).toBe("unavailable");
    const first = page.getByRole("group", { name: "first workbench" });
    await expect(first.getByLabel("Save status first")).toContainText(
      "Saving unavailable",
    );
    const editor = first.getByRole("textbox", { name: "Source first" });
    await editor.fill("later edit");
    await expect.poll(() => editorText(editor)).toBe("later edit");
    await page.waitForTimeout(400);
    expect((await loadDraft(page, courseId))?.source).toBe("one");
    const download = page.waitForEvent("download");
    await first
      .getByRole("button", { name: "Export backup for first" })
      .click();
    await download;
  });
}

test("unpreservable custom-store mismatch reports unavailable without stale saved status", async ({
  page,
  context,
}) => {
  const courseId = "departure-custom-no-stage";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await seedDraft(page, courseId, "saved A");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await page.evaluate(() => window.demo.disableAlternativeStaging());

  const other = await context.newPage();
  await other.goto(`/?course=${courseId}`);
  await expect(other.locator("html")).toHaveAttribute("data-ready", "true");
  await other
    .getByRole("textbox", { name: "Source first" })
    .fill("competing B");
  await expect(other.getByLabel("Save status first")).toContainText(
    "Saved in this browser",
  );

  const first = page.getByRole("group", { name: "first workbench" });
  expect(
    await page.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("unavailable");
  await expect(first.getByLabel("Save status first")).not.toContainText(
    "Saved in this browser",
  );
  const editor = first.getByRole("textbox", { name: "Source first" });
  await editor.fill("later C");
  await expect.poll(() => editorText(editor)).toBe("later C");
  expect((await loadDraft(page, courseId))?.source).toBe("competing B");
  const download = page.waitForEvent("download");
  await first.getByRole("button", { name: "Export backup for first" }).click();
  await download;
});

test("concurrent departure requests share a held save and agree on the candidate", async ({
  page,
}) => {
  const courseId = "departure-concurrent";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  await page.evaluate(() => window.demo.pauseNextSave());
  await page.getByRole("textbox", { name: "Source first" }).fill("shared A");
  await expect
    .poll(() => page.evaluate(() => window.demo.savePaused()))
    .toBe(true);

  await page.evaluate(() => {
    window.departures = { settled: false };
    void Promise.all([
      window.demo.prepareDeparture("first"),
      window.demo.prepareDeparture("first"),
    ]).then((receipts) => {
      window.departures = {
        settled: true,
        statuses: receipts.map((receipt) => receipt.status),
      };
    });
  });
  expect(await page.evaluate(() => window.departures.settled)).toBe(false);
  await page.evaluate(() => window.demo.releaseSave());
  await expect
    .poll(() => page.evaluate(() => window.departures))
    .toEqual({ settled: true, statuses: ["saved", "saved"] });

  const stored = await page.evaluate(async (id) => {
    const store = await window.demo.newStore();
    try {
      return await store.loadDraft(id, "first");
    } finally {
      store.close();
    }
  }, courseId);
  expect(stored?.source).toBe("shared A");
  expect(stored?.alternatives).toEqual([]);
});

test("departure confirms a conflicting local draft without replacing the competing primary", async ({
  page,
  context,
}) => {
  const courseId = "departure-conflict";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const local = await context.newPage();
  await local.goto(`/?course=${courseId}`);
  await expect(local.locator("html")).toHaveAttribute("data-ready", "true");

  await page.getByRole("textbox", { name: "Source first" }).fill("competing A");
  await expect(page.getByLabel("Save status first")).toContainText(
    "Saved in this browser",
  );
  await local.getByRole("textbox", { name: "Source first" }).fill("local B");
  expect(
    await local.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("recoverable");

  const stored = await loadDraft(page, courseId);
  expect(stored?.source).toBe("competing A");
  expect(stored?.alternatives).toEqual(
    expect.arrayContaining([expect.objectContaining({ source: "local B" })]),
  );
});

test("idle departure recovers a primary replaced by another tab", async ({
  page,
  context,
}) => {
  const courseId = "departure-idle-replaced-primary";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await seedDraft(page, courseId, "saved A");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const other = await context.newPage();
  await other.goto(`/?course=${courseId}`);
  await expect(other.locator("html")).toHaveAttribute("data-ready", "true");

  await other
    .getByRole("textbox", { name: "Source first" })
    .fill("competing B");
  await expect(other.getByLabel("Save status first")).toContainText(
    "Saved in this browser",
  );
  expect((await loadDraft(page, courseId))?.source).toBe("competing B");

  expect(
    await page.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("recoverable");
  const stored = await loadDraft(page, courseId);
  expect(stored?.source).toBe("competing B");
  expect(stored?.alternatives).toEqual(
    expect.arrayContaining([expect.objectContaining({ source: "saved A" })]),
  );
});

test("idle departure preserves older same-source evidence after another tab rechecks", async ({
  page,
  context,
}) => {
  const courseId = "departure-idle-changed-evidence";
  const evidence = (label) => ({
    passed: true,
    source: "same A",
    exerciseRevision: 1,
    checkRevision: 1,
    executionKey: "synthetic-v1",
    evidence: label,
  });
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await seedDraft(page, courseId, "same A", evidence("older pass"));
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const other = await context.newPage();
  await other.goto(`/?course=${courseId}`);
  await expect(other.locator("html")).toHaveAttribute("data-ready", "true");

  await other.getByRole("button", { name: "Check first" }).click();
  await other.evaluate(
    (newEvidence) =>
      window.demo.complete("first", "check", {
        kind: "success",
        verification: newEvidence,
      }),
    evidence("newer pass"),
  );
  await expect(other.getByLabel("Save status first")).toContainText(
    "Saved in this browser",
  );
  expect((await loadDraft(page, courseId))?.verification?.evidence).toBe(
    "newer pass",
  );

  expect(
    await page.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("recoverable");
  const stored = await loadDraft(page, courseId);
  expect(stored?.verification?.evidence).toBe("newer pass");
  expect(stored?.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "same A",
        verification: expect.objectContaining({ evidence: "older pass" }),
      }),
    ]),
  );
});

test("idle departure of an unchanged restored draft does not add a revision or alternative", async ({
  page,
}) => {
  const courseId = "departure-idle-unchanged";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await seedDraft(page, courseId, "saved A");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  const before = await loadDraft(page, courseId);
  expect(
    await page.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("saved");
  const after = await loadDraft(page, courseId);
  expect(after).toEqual(before);
});

test("host staying after recoverable departure keeps a later edit off the competing primary", async ({
  page,
  context,
}) => {
  const courseId = "departure-stay-then-edit";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await seedDraft(page, courseId, "saved A");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const other = await context.newPage();
  await other.goto(`/?course=${courseId}`);
  await expect(other.locator("html")).toHaveAttribute("data-ready", "true");
  await other
    .getByRole("textbox", { name: "Source first" })
    .fill("competing B");
  await expect(other.getByLabel("Save status first")).toContainText(
    "Saved in this browser",
  );

  const firstStatus = await page.evaluate(async () =>
    (await window.demo.prepareDeparture("first")).status,
  );
  await page.getByRole("textbox", { name: "Source first" }).fill("later C");
  const secondStatus = await page.evaluate(async () =>
    (await window.demo.prepareDeparture("first")).status,
  );
  const stored = await loadDraft(page, courseId);
  expect([firstStatus, secondStatus]).toEqual(["recoverable", "recoverable"]);
  expect(stored?.source).toBe("competing B");
  expect(stored?.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source: "saved A", expectedRevision: 1 }),
      expect.objectContaining({ source: "later C", expectedRevision: 1 }),
    ]),
  );
});

test("departure preserves a checked edit from a conflict-only record without selecting a primary", async ({
  page,
}) => {
  const courseId = "departure-conflict-only";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const seed = await page.evaluate(async (id) => {
    const store = await window.demo.newStore();
    try {
      return await store.saveDraft({
        courseId: id,
        courseRevision: 1,
        blockId: "first",
        exerciseRevision: 1,
        source: "retained A",
        expectedRevision: 1,
      });
    } finally {
      store.close();
    }
  }, courseId);
  expect(seed.status).toBe("conflict");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  const first = page.getByRole("group", { name: "first workbench" });
  await first.getByRole("textbox", { name: "Source first" }).fill("new C");
  await first.getByRole("button", { name: "Check first" }).click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      verification: {
        passed: true,
        source: "new C",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "new C pass",
      },
    }),
  );
  await expect(first).toContainText("Current source verified");
  expect(
    await page.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("recoverable");

  const stored = await loadDraft(page, courseId);
  expect(stored?.source).toBeNull();
  expect(stored?.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source: "retained A" }),
      expect.objectContaining({
        source: "new C",
        expectedRevision: 0,
        verification: expect.objectContaining({ evidence: "new C pass" }),
      }),
    ]),
  );
});

test("departure restages a newer checked edit arriving during conflict staging", async ({
  page,
  context,
}) => {
  const courseId = "departure-staging-newer-check";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const local = await context.newPage();
  await local.goto(`/?course=${courseId}`);
  await expect(local.locator("html")).toHaveAttribute("data-ready", "true");

  await page.getByRole("textbox", { name: "Source first" }).fill("competing A");
  await expect(page.getByLabel("Save status first")).toContainText(
    "Saved in this browser",
  );
  const editor = local.getByRole("textbox", { name: "Source first" });
  await editor.fill("local B");
  await expect(local.getByLabel("Save status first")).toContainText(
    "Draft conflict detected",
  );

  await local.evaluate(() => window.demo.pauseNextStage());
  await local.evaluate(() => {
    window.departure = { settled: false };
    void window.demo.prepareDeparture("first").then((receipt) => {
      window.departure = { settled: true, status: receipt.status };
    });
  });
  await expect
    .poll(() => local.evaluate(() => window.demo.stagePaused()))
    .toBe(true);
  await editor.fill("local C");
  await local.getByRole("button", { name: "Check first" }).click();
  await local.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      verification: {
        passed: true,
        source: "local C",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "C pass during stage",
      },
    }),
  );
  await expect(
    local.getByRole("group", { name: "first workbench" }),
  ).toContainText("Current source verified");
  expect(await local.evaluate(() => window.departure.settled)).toBe(false);
  await local.evaluate(() => window.demo.releaseStage());
  await expect
    .poll(() => local.evaluate(() => window.departure))
    .toEqual({ settled: true, status: "recoverable" });

  const stored = await loadDraft(page, courseId);
  expect(stored?.source).toBe("competing A");
  expect(stored?.alternatives).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source: "local B" }),
      expect.objectContaining({
        source: "local C",
        verification: expect.objectContaining({
          evidence: "C pass during stage",
        }),
      }),
    ]),
  );
});

test("departure waits for a pending choice and preserves edits made during it", async ({
  page,
  context,
}) => {
  const courseId = "departure-pending-choice";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const local = await context.newPage();
  await local.goto(`/?course=${courseId}`);
  await expect(local.locator("html")).toHaveAttribute("data-ready", "true");

  await page.getByRole("textbox", { name: "Source first" }).fill("competing A");
  await expect(page.getByLabel("Save status first")).toContainText(
    "Saved in this browser",
  );
  const editor = local.getByRole("textbox", { name: "Source first" });
  await editor.fill("local B");
  await expect(local.getByLabel("Save status first")).toContainText(
    "Draft conflict detected",
  );

  await local.evaluate(() => window.demo.pauseNextResolve());
  await local.getByRole("button", { name: "Keep my draft" }).click();
  await expect
    .poll(() => local.evaluate(() => window.demo.resolvePaused()))
    .toBe(true);
  await local.evaluate(() => {
    window.departure = { settled: false };
    void window.demo.prepareDeparture("first").then((receipt) => {
      window.departure = { settled: true, status: receipt.status };
    });
  });
  expect(await local.evaluate(() => window.departure.settled)).toBe(false);
  await editor.fill("local C");
  await local.evaluate(() => window.demo.releaseResolve());
  await expect
    .poll(() => local.evaluate(() => window.departure))
    .toMatchObject({ settled: true, status: /saved|recoverable/ });

  const stored = await loadDraft(page, courseId);
  expect([
    stored?.source,
    ...stored.alternatives.map((item) => item.source),
  ]).toContain("local C");
});

test("departure records a new Check pass for unchanged source", async ({
  page,
}) => {
  const courseId = "departure-new-pass";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  expect(
    await page.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("saved");

  await page.getByRole("button", { name: "Check first" }).click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      verification: {
        passed: true,
        source: "one",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "new pass",
      },
    }),
  );
  await expect(
    page.getByRole("group", { name: "first workbench" }),
  ).toContainText("Current source verified");
  expect(
    await page.evaluate(
      async () => (await window.demo.prepareDeparture("first")).status,
    ),
  ).toBe("saved");
  expect((await loadDraft(page, courseId))?.verification?.evidence).toBe(
    "new pass",
  );
});

test("departure retains an accepted failing Check that arrives during an older save", async ({
  page,
}) => {
  const courseId = "departure-new-failure";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const check = page.getByRole("button", { name: "Check first" });

  await page.evaluate(() => window.demo.pauseNextSave());
  await check.click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      verification: {
        passed: true,
        source: "one",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "older pass",
      },
    }),
  );
  await expect
    .poll(() => page.evaluate(() => window.demo.savePaused()))
    .toBe(true);
  await page.evaluate(() => {
    window.departure = { settled: false };
    void window.demo.prepareDeparture("first").then((receipt) => {
      window.departure = { settled: true, status: receipt.status };
    });
  });
  await check.click();
  await page.evaluate(() =>
    window.demo.complete("first", "check", {
      kind: "success",
      verification: {
        passed: false,
        source: "one",
        exerciseRevision: 1,
        checkRevision: 1,
        executionKey: "synthetic-v1",
        evidence: "new failure",
      },
    }),
  );
  await expect(
    page.getByRole("group", { name: "first workbench" }),
  ).toContainText("Check did not pass");
  await page.evaluate(() => window.demo.releaseSave());
  await expect
    .poll(() => page.evaluate(() => window.departure))
    .toEqual({ settled: true, status: "saved" });
  expect((await loadDraft(page, courseId))?.verification).toBeUndefined();
});

test("a superseded mount cannot report an editor it never created as saved", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  const outcome = await page.evaluate(() =>
    window.demo.replacementWhileLoading(),
  );
  expect(outcome).toMatchObject({
    oldDepartureStatus: "unavailable",
    groupLabel: "replacement workbench",
    editorText: "new",
  });
});

test("disposal during an unconfirmed departure returns unavailable without late UI", async ({
  page,
}) => {
  await page.goto("/?course=departure-disposed");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await page.evaluate(() => window.demo.pauseNextSave());
  await page.getByRole("textbox", { name: "Source first" }).fill("held A");
  await expect
    .poll(() => page.evaluate(() => window.demo.savePaused()))
    .toBe(true);

  await page.evaluate(() => {
    window.departure = { settled: false };
    void window.demo.prepareDeparture("first").then((receipt) => {
      window.departure = { settled: true, status: receipt.status };
    });
    window.demo.dispose("first");
  });
  await page.evaluate(() => window.demo.releaseSave());
  await expect
    .poll(() => page.evaluate(() => window.departure))
    .toEqual({ settled: true, status: "unavailable" });
  await expect(
    page.getByRole("group", { name: "first workbench" }),
  ).toHaveCount(0);
});

test("host navigation preserves A through A to B to A", async ({ page }) => {
  const courseId = "departure-host-navigation";
  await page.goto(`/?course=${courseId}`);
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await page.evaluate(() => window.demo.startNavigation());

  await page.getByRole("textbox", { name: "Source nav-a" }).fill("latest A");
  expect(
    await page.evaluate(() => window.demo.navigateTo("nav-b")),
  ).toMatchObject({
    navigated: true,
    status: "saved",
  });
  await expect(
    page.getByRole("group", { name: "nav-b workbench" }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => window.demo.navigateTo("nav-a")),
  ).toMatchObject({
    navigated: true,
    status: "saved",
  });
  await expect
    .poll(() => editorText(page.getByRole("textbox", { name: "Source nav-a" })))
    .toBe("latest A");
  expect(
    (
      await page.evaluate(async (id) => {
        const store = await window.demo.newStore();
        try {
          return await store.loadDraft(id, "nav-a");
        } finally {
          store.close();
        }
      }, courseId)
    )?.source,
  ).toBe("latest A");
});

test("host stays on unavailable departure with export, then permits explicit discard", async ({
  page,
}) => {
  await page.goto("/?course=departure-host-failure");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
  await page.evaluate(() => window.demo.startNavigation());
  const editor = page.getByRole("textbox", { name: "Source nav-a" });
  await page.evaluate(() => window.demo.failNextIndexedDBPut());
  await editor.fill("unsaved A");
  expect(
    await page.evaluate(() => window.demo.navigateTo("nav-b")),
  ).toMatchObject({
    navigated: false,
    status: "unavailable",
    blockId: "nav-a",
  });
  await expect.poll(() => editorText(editor)).toBe("unsaved A");
  const download = page.waitForEvent("download");
  await page
    .getByRole("group", { name: "nav-a workbench" })
    .getByRole("button", { name: "Export backup for nav-a" })
    .click();
  await download;
  expect(
    await page.evaluate(() => window.demo.navigateTo("nav-b", true)),
  ).toMatchObject({
    navigated: true,
    status: "discarded",
    blockId: "nav-b",
  });
});
