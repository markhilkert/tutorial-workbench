import { expect, test } from "playwright/test";

test("Pagecraft sessions are independent and conflicting shared configuration preserves live state", async ({ page }) => {
  await page.goto("/pagecraft-session.html");
  await expect.poll(() => page.evaluate(() => Boolean(window.pagecraftSession))).toBe(true);

  const insert = await page.evaluate(() =>
    window.pagecraftSession.runLab("INSERT INTO users VALUES (8, 'Lin')"),
  );
  expect(insert.kind).toBe("success");

  const separate = await page.evaluate(() =>
    window.pagecraftSession.runOther("SELECT * FROM users WHERE id = 8"),
  );
  expect(separate.kind).toBe("success");
  expect(JSON.stringify(separate)).not.toContain("Lin");

  const conflict = await page.evaluate(() => {
    try {
      window.pagecraftSession.conflictingSeed();
      return null;
    } catch (error) {
      return String(error);
    }
  });
  expect(conflict).toBeTruthy();

  const shared = await page.evaluate(() =>
    window.pagecraftSession.runLab("SELECT * FROM users WHERE id = 8"),
  );
  expect(shared.kind).toBe("success");
  expect(JSON.stringify(shared)).toContain("Lin");
});
