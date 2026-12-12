import { defineConfig } from "playwright/test";

const testPort = Number(process.env.TUTORIAL_TEST_PORT ?? "4173");

export default defineConfig({
  testDir: "./tests",
  testMatch: "*.browser.spec.mjs",
  timeout: 15_000,
  expect: { timeout: 3_000 },
  workers: 1,
  reporter: "list",
  use: { baseURL: `http://127.0.0.1:${testPort}` },
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "firefox", use: { browserName: "firefox" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
  webServer: {
    command: "node tests/serve.mjs",
    url: `http://127.0.0.1:${testPort}/health`,
    reuseExistingServer: false,
    timeout: 10_000,
  },
});
