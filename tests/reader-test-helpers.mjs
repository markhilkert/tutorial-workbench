import { readFile } from "node:fs/promises";

export async function clickChapter(page, title) {
  const contents = page.getByRole("button", { name: "Contents" });
  if ((await contents.getAttribute("aria-expanded")) !== "true") {
    await contents.click();
  }
  await page.getByRole("link", { name: title }).click();
}

export async function openCourseMenu(page) {
  const menu = page.getByRole("button", { name: "Course", exact: true });
  if ((await menu.getAttribute("aria-expanded")) !== "true") {
    await menu.click();
  }
}

export async function downloadCourseBackup(page) {
  await openCourseMenu(page);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Back up course", exact: true }).click(),
  ]);
  return JSON.parse(await readFile(await download.path(), "utf8"));
}

export async function openCourseRestore(page) {
  await openCourseMenu(page);
  const restore = page.locator("details.course-backup");
  if (!(await restore.evaluate((node) => node.open))) {
    await restore.locator(":scope > summary").click();
  }
}
