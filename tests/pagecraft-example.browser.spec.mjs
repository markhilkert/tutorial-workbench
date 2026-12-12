import { expect, test } from "playwright/test";

test("Pagecraft example shares a real seeded database and orders commands across two blocks", async ({
  page,
}) => {
  await page.goto("/pagecraft-example.html");

  const first = page.locator("#query-one");
  const second = page.locator("#query-two");
  await expect(
    first.getByRole("button", { name: "Run query-one" }),
  ).toBeVisible();

  await first.getByRole("button", { name: "Run query-one" }).click();
  await expect(first.getByLabel("Pagecraft result query-one")).toContainText(
    "Ada",
  );
  await expect(first.getByLabel("Pagecraft result query-one")).toContainText(
    "Heap pages: 1",
  );
  await expect(first).not.toContainText("Current source verified.");

  await first.getByRole("textbox").fill("INSERT INTO users VALUES (8, 'Lin')");
  await first.getByRole("button", { name: "Run query-one" }).click();
  await second.getByRole("textbox").fill("SELECT * FROM users WHERE id = 8");
  await second.getByRole("button", { name: "Run query-two" }).click();
  await expect(second.getByLabel("Pagecraft result query-two")).toContainText(
    "Lin",
  );
  await expect(second.getByLabel("Pagecraft result query-two")).toContainText(
    "Heap pages: 1",
  );

  await second.getByRole("button", { name: "Run query-two" }).click();
  await expect(second.getByLabel("Pagecraft result query-two")).toContainText(
    "Lin",
  );
});

test("Pagecraft example retains its session after a persisted transition and later tears down", async ({
  page,
}) => {
  await page.goto("/pagecraft-example.html");
  const first = page.locator("#query-one");
  const second = page.locator("#query-two");
  await first.getByRole("textbox").fill("INSERT INTO users VALUES (8, 'Lin')");
  await first.getByRole("button", { name: "Run query-one" }).click();

  await page.evaluate(() => {
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: true }),
    );
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
  });
  await expect(second.getByRole("textbox")).toBeVisible({ timeout: 1000 });
  await second.getByRole("textbox").fill("SELECT * FROM users WHERE id = 8");
  await second.getByRole("button", { name: "Run query-two" }).click();
  await expect(second.getByLabel("Pagecraft result query-two")).toContainText(
    "Lin",
  );

  await page.evaluate(() => {
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: false }),
    );
  });
  await expect(first.getByRole("textbox")).toHaveCount(0);
  await expect(second.getByRole("textbox")).toHaveCount(0);
});
