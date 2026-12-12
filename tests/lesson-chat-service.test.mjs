import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import test from "node:test";
import { createLessonChatHandler } from "../src/chat/privateService.mjs";

test("private chat accepts only bounded same-origin lesson questions on its own route", async () => {
  const calls = [];
  const server = createServer(
    createLessonChatHandler({
      allowedHost: "127.0.0.1",
      allowedOrigin: "http://127.0.0.1:18401",
      allowedCourseIds: ["rust-first-conversation", "pagecraft-row-codec"],
      answer: async (question) => {
        calls.push(question);
        return "A contextual answer";
      },
    }),
  );
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const url = `http://127.0.0.1:${server.address().port}/api/lesson-chat`;
  const valid = {
    courseId: "rust-first-conversation",
    chapterId: "first-conversation",
    blockId: "complete-program",
    question: "Why 42?",
    context: "The visible lesson and submitted source produced 42.",
    turns: [],
  };
  async function request(path = url, body = valid, overrides = {}) {
    const { headers = {}, ...otherOptions } = overrides;
    return fetch(path, {
      method: "POST",
      headers: {
        host: "127.0.0.1",
        origin: "http://127.0.0.1:18401",
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
      ...otherOptions,
    });
  }
  async function statusWithHost(host) {
    return new Promise((resolve, reject) => {
      const outgoing = httpRequest(
        url,
        {
          method: "POST",
          headers: {
            host,
            origin: "http://127.0.0.1:18401",
            "content-type": "application/json",
          },
        },
        (incoming) => {
          incoming.resume();
          incoming.on("end", () => resolve(incoming.statusCode));
        },
      );
      outgoing.on("error", reject);
      outgoing.end(JSON.stringify(valid));
    });
  }
  try {
    assert.equal((await request(`${url}/other`)).status, 404);
    assert.equal(
      (await request(url, valid, { method: "GET", body: undefined })).status,
      405,
    );
    assert.equal(
      (
        await request(url, valid, {
          headers: { origin: "https://other.invalid" },
        })
      ).status,
      403,
    );
    assert.equal(await statusWithHost("other.invalid"), 403);
    assert.equal(
      (await request(url, valid, { headers: { "content-type": "text/plain" } }))
        .status,
      415,
    );
    assert.equal(
      (await request(url, { ...valid, model: "other", tools: ["shell"] }))
        .status,
      400,
    );
    assert.equal(
      (await request(url, { ...valid, courseId: "unrelated-course" })).status,
      400,
    );
    assert.equal(
      (await request(url, { ...valid, question: "x".repeat(20_000) })).status,
      413,
    );
    assert.equal(calls.length, 0);
    const response = await request();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { answer: "A contextual answer" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].question, "Why 42?");
  } finally {
    await new Promise((closed) => server.close(closed));
  }
});
