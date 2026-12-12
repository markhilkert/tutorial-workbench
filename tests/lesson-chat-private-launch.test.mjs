import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";

async function unusedPort() {
  const server = createServer();
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const port = server.address().port;
  await new Promise((closed) => server.close(closed));
  return port;
}

function request(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({
      hostname: "127.0.0.1",
      port,
      path,
      method: "GET",
      headers,
    }, (incoming) => {
      const chunks = [];
      incoming.on("data", (chunk) => chunks.push(chunk));
      incoming.on("end", () => resolve({
        status: incoming.statusCode,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    outgoing.once("error", reject);
    outgoing.end();
  });
}

test("private chat CLI starts loopback-only and serves no unrelated routes", {
  skip: process.platform !== "darwin",
}, async () => {
  const localDirectory = join(process.cwd(), ".local", "lesson-chat", `test-${randomUUID()}`);
  await mkdir(localDirectory, { recursive: true });
  const configPath = join(localDirectory, "config.json");
  const port = await unusedPort();
  await writeFile(
    configPath,
    JSON.stringify({
      allowedHost: "chat-preview.invalid:8443",
      allowedOrigin: "https://chat-preview.invalid:8443",
      allowedCourseIds: ["course-alpha", "course-beta"],
      port,
    }),
    { mode: 0o600 },
  );

  const child = spawn(process.execPath, ["src/chat/privateServer.mjs", configPath], {
    cwd: process.cwd(),
    env: Object.fromEntries(
      ["HOME", "PATH", "TMPDIR"]
        .filter((key) => typeof process.env[key] === "string")
        .map((key) => [key, process.env[key]]),
    ),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
  let childExited = false;
  child.once("exit", () => (childExited = true));

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("private chat CLI did not start")), 5_000);
      const onOutput = () => {
        if (!stdout.includes("Private lesson chat listening")) return;
        clearTimeout(timer);
        child.stdout.removeListener("data", onOutput);
        resolve();
      };
      child.stdout.on("data", onOutput);
      onOutput();
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`private chat CLI exited with ${code}: ${stderr}`));
      });
    });

    const expectedHeaders = {
      host: "chat-preview.invalid:8443",
      origin: "https://chat-preview.invalid:8443",
    };
    const health = await request(port, "/api/lesson-chat", expectedHeaders);
    assert.equal(health.status, 405);
    assert.match(JSON.parse(health.body).error, /use post/i);
    assert.equal((await request(port, "/existing-course.html")).status, 404);
    assert.doesNotMatch(stdout + stderr, /chat-preview\.invalid|config\.json/i);
  } finally {
    if (!childExited) {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    }
    await rm(localDirectory, { recursive: true, force: true });
  }
});
