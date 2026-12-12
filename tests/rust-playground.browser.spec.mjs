import { expect, test } from "playwright/test";

const goodSource = "pub fn sum_even(limit: u32) -> u32 { (0..=limit).filter(|n| n % 2 == 0).sum() }";
const badSource = "pub fn sum_even(limit: u32) -> u32 { limit }";
const testNames = ["checks::zero", "checks::one", "checks::six", "checks::seven", "checks::thousand"];

function serviceResult(failed = []) {
  const passed = testNames.length - failed.length;
  return {
    success: failed.length === 0,
    exitDetail: `exit code: ${failed.length ? 101 : 0}`,
    stdout: [
      "running 5 tests",
      ...testNames.map((name) => `test ${name} ... ${failed.includes(name) ? "FAILED" : "ok"}`),
      "",
      `test result: ${failed.length ? "FAILED" : "ok"}. ${passed} passed; ${failed.length} failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s`,
    ].join("\n"),
    stderr: failed.length ? "failed test output" : "",
  };
}

async function pendingRequest(page) {
  await expect.poll(() => page.evaluate(() => window.rustFixture.pending().length)).toBe(1);
  return page.evaluate(() => window.rustFixture.pending()[0]);
}

test("Rust Run, Check, and Format use the mounted workbench without losing newer edits", async ({ page }) => {
  await page.goto("/rust.html");
  await page.evaluate(() => window.rustFixture.ready);
  await expect(page.getByText(/source to the public Rust Playground/i)).toBeVisible();
  const example = page.locator("#example");
  const exercise = page.locator("#exercise");

  await example.getByRole("button", { name: "Run example" }).click();
  const runRequest = await pendingRequest(page);
  expect(runRequest.body.tests).toBe(false);
  expect(runRequest.body.crateType).toBe("bin");
  expect(runRequest.body.code).toContain('println!("42")');
  await page.evaluate(() => window.rustFixture.replyNext({
    success: true,
    exitDetail: "exit code: 0",
    stdout: "42\n",
    stderr: "",
  }));
  await expect(example).toContainText("42");
  await expect(example).not.toContainText("Current source verified.");

  const editor = exercise.getByRole("textbox");
  await editor.fill(goodSource);
  await exercise.getByRole("button", { name: "Check even-sum" }).click();
  const checkRequest = await pendingRequest(page);
  expect(checkRequest.body.tests).toBe(true);
  expect(checkRequest.body.crateType).toBe("lib");
  expect(checkRequest.body.code).toContain(goodSource);
  expect(checkRequest.body.code).toContain("assert_eq!(sum_even(1000), 250500)");
  await page.evaluate((result) => window.rustFixture.replyNext(result), serviceResult());
  await expect(exercise).toContainText("Current source verified.");

  await editor.fill(badSource);
  await exercise.getByRole("button", { name: "Check even-sum" }).click();
  await pendingRequest(page);
  await page.evaluate((result) => window.rustFixture.replyNext(result), serviceResult(["checks::six"]));
  await expect(exercise).toContainText("test checks::six ... FAILED");
  await expect(exercise).toContainText("4 passed; 1 failed");
  await expect(exercise).not.toContainText("Current source verified.");

  await exercise.getByRole("button", { name: "Format even-sum" }).click();
  const formatRequest = await pendingRequest(page);
  expect(formatRequest.body.code).toBe(badSource);
  expect(formatRequest.body.code).not.toContain("#[test]");
  const newerSource = "pub fn sum_even(limit: u32) -> u32 { limit + 1 }";
  await editor.fill(newerSource);
  await page.evaluate(() => window.rustFixture.replyNext({
    success: true,
    exitDetail: "exit code: 0",
    code: "pub fn sum_even(limit: u32) -> u32 {\n    limit\n}\n",
    stdout: "",
    stderr: "",
  }));
  await expect(editor).toHaveValue(newerSource);
});
