import { expect, test } from "playwright/test";

const names = ["zero", "one", "six", "seven", "thousand"];
const correctSource =
  "pub fn sum_even(limit: u32) -> u32 { (0..=limit).filter(|n| n % 2 == 0).sum() }";

test("author example mounts runnable Rust and editable even-sum Check", async ({
  page,
}) => {
  const requests = [];
  await page.route("https://play.rust-lang.org/**", async (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    const isCheck = body.tests === true;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        exitDetail: "exit code: 0",
        stdout: isCheck
          ? [
              "running 5 tests",
              ...names.map((name) => `test checks::${name} ... ok`),
              "",
              "test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
              "",
              "running 0 tests",
              "",
              "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
            ].join("\n")
          : "42\n",
        stderr: "",
      }),
    });
  });

  await page.goto("/author-example.html");
  await expect(page.getByText(/source.*Rust Playground/i)).toBeVisible();
  expect(requests).toHaveLength(0);

  await page.getByRole("button", { name: "Run example" }).click();
  await expect(
    page.getByRole("group", { name: "example workbench" }),
  ).toContainText("42");
  expect(requests).toHaveLength(1);
  expect(requests[0].tests).toBe(false);

  const exercise = page.getByRole("group", { name: "even-sum workbench" });
  await exercise.getByRole("textbox").fill(correctSource);
  await exercise.getByRole("button", { name: "Check even-sum" }).click();
  await expect(exercise).toContainText("Current source verified.");
  expect(requests).toHaveLength(2);
  expect(requests[1].tests).toBe(true);
  expect(requests[1].code).toContain(correctSource);
  expect(requests[1].code).toContain("assert_eq!(sum_even(1000), 250500)");
});

test("Rust author example survives a persisted transition and later tears down", async ({
  page,
}) => {
  const requests = [];
  await page.route("https://play.rust-lang.org/**", async (route) => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        exitDetail: "exit code: 0",
        stdout: "restored\n",
        stderr: "",
      }),
    });
  });
  await page.goto("/author-example.html");
  const example = page.getByRole("group", { name: "example workbench" });
  await expect(example.getByRole("textbox")).toBeVisible();

  await page.evaluate(() => {
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: true }),
    );
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
  });
  await expect(example.getByRole("textbox")).toBeVisible({ timeout: 1000 });
  await example
    .getByRole("textbox")
    .fill('fn main() { println!("restored"); }');
  await example.getByRole("button", { name: "Run example" }).click();
  await expect(example).toContainText("restored");
  expect(requests).toHaveLength(1);
  expect(requests[0].code).toContain('println!("restored")');

  await page.evaluate(() => {
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: false }),
    );
  });
  await expect(example.getByRole("textbox")).toHaveCount(0);
});
