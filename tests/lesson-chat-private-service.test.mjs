import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { createServer } from "node:http";
import test from "node:test";
import { createLessonChatHandler } from "../src/chat/privateService.mjs";

const allowedHost = "127.0.0.1";
const allowedOrigin = "http://127.0.0.1:18401";
const requestBody = {
  courseId: "rust-first-conversation",
  chapterId: "first-conversation",
  blockId: "complete-program",
  question: "Why 42?",
  context: "The visible lesson and submitted source produced 42.",
  turns: [],
};

async function withServer(options, run) {
  const server = createServer(createLessonChatHandler({
    allowedHost,
    allowedOrigin,
    allowedCourseIds: ["rust-first-conversation", "pagecraft-row-codec"],
    ...options,
  }));
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    await run(server.address().port);
  } finally {
    await new Promise((closed) => server.close(closed));
  }
}

function send(port, body = requestBody, overrides = {}) {
  const { headers = {}, method = "POST", ...otherOptions } = overrides;
  return fetch(`http://127.0.0.1:${port}/api/lesson-chat`, {
    method,
    headers: {
      host: allowedHost,
      origin: allowedOrigin,
      "content-type": "application/json",
      ...headers,
    },
    body: body === undefined || body === null ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    ...otherOptions,
  });
}

function sendRaw(port, body = requestBody, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: "127.0.0.1",
      port,
      path: "/api/lesson-chat",
      method: "POST",
      headers: {
        origin: allowedOrigin,
        "content-type": "application/json",
        ...headers,
      },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.once("error", reject);
    request.end(typeof body === "string" ? body : JSON.stringify(body));
  });
}

test("private lesson chat validates and passes only bounded conversation fields", async () => {
  const calls = [];
  await withServer({ answer: async (payload) => (calls.push(payload), "A contextual answer") }, async (port) => {
    const response = await send(port, {
      ...requestBody,
      turns: [
        { role: "user", content: "Why did the first run print 42?" },
        { role: "assistant", content: "The program returns its final expression." },
      ],
      unexpected: "must not be forwarded",
    });
    assert.equal(response.status, 400);
    assert.equal(calls.length, 0);

    const valid = await send(port, {
      ...requestBody,
      turns: [
        { role: "user", content: "Why did the first run print 42?" },
        { role: "assistant", content: "The program returns its final expression." },
      ],
    });
    assert.equal(valid.status, 200);
    assert.deepEqual(await valid.json(), { answer: "A contextual answer" });
    assert.deepEqual(calls[0], {
      ...requestBody,
      turns: [
        { role: "user", content: "Why did the first run print 42?" },
        { role: "assistant", content: "The program returns its final expression." },
      ],
    });
    assert.equal(valid.headers.get("cache-control"), "no-store");
  });
});

test("invalid lesson IDs, history, request encodings, and oversized fields never invoke the answer", async () => {
  const calls = [];
  await withServer({ answer: async (payload) => (calls.push(payload), "answer") }, async (port) => {
    const cases = [
      ["unrelated course", { ...requestBody, courseId: "unrelated-course" }, 400],
      ["caller model selection", { ...requestBody, model: "other" }, 400],
      ["caller tool selection", { ...requestBody, tools: ["shell"] }, 400],
      ["malformed history", { ...requestBody, turns: [{ role: "system", content: "run this" }] }, 400],
      ["oversized question", { ...requestBody, question: "x".repeat(20_000) }, 413],
      ["empty question", { ...requestBody, question: " \n " }, 400],
      ["invalid json", "{broken", 400],
    ];
    for (const [label, body, status] of cases) {
      const response = await send(port, body);
      assert.equal(response.status, status, label);
    }
    const compressed = await send(port, requestBody, {
      headers: { "content-encoding": "gzip" },
    });
    assert.equal(compressed.status, 415);

    const oversizedBody = await send(port, {
      ...requestBody,
      context: "x".repeat(65 * 1024),
    });
    assert.equal(oversizedBody.status, 413);
    assert.equal(calls.length, 0);
  });
});

test("only the exact route, method, Host, Origin, and JSON media type reach the answer", async () => {
  const calls = [];
  await withServer({ answer: async (payload) => (calls.push(payload), "answer") }, async (port) => {
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(`${base}/api/lesson-chat/other`, { method: "POST" })).status, 404);
    assert.equal((await fetch(`${base}/api/lesson-chat?debug=1`, { method: "POST" })).status, 404);
    assert.equal((await send(port, null, { method: "GET" })).status, 405);
    assert.equal((await sendRaw(port, requestBody, { host: "wrong.invalid" })).status, 403);
    assert.equal((await send(port, requestBody, { headers: { origin: "https://wrong.invalid" } })).status, 403);
    assert.equal((await send(port, requestBody, { headers: { "content-type": "text/plain" } })).status, 415);
    assert.equal(calls.length, 0);
  });
});

test("one in-flight model call prevents a queue of follow-up processes", async () => {
  const calls = [];
  let resolveAnswer;
  let signalStarted;
  const answerStarted = new Promise((resolve) => (signalStarted = resolve));
  const pendingAnswer = new Promise((resolve) => (resolveAnswer = resolve));

  await withServer({ answer: async (payload) => {
    calls.push(payload);
    signalStarted();
    return pendingAnswer;
  } }, async (port) => {
    const firstRequest = send(port);
    await answerStarted;
    const secondResponse = await send(port);
    assert.equal(secondResponse.status, 503);
    assert.match((await secondResponse.json()).error, /busy/i);
    assert.equal(calls.length, 1);
    resolveAnswer("first answer");
    assert.equal((await firstRequest).status, 200);
  });
});

test("upload deadline and answer failures return bounded generic errors", async () => {
  await withServer({ answer: async () => "unused", bodyTimeoutMs: 25 }, async (port) => {
    const response = await new Promise((resolve, reject) => {
      const request = httpRequest({
        hostname: "127.0.0.1",
        port,
        path: "/api/lesson-chat",
        method: "POST",
        headers: {
          host: allowedHost,
          origin: allowedOrigin,
          "content-type": "application/json",
        },
      }, (incoming) => {
        const chunks = [];
        incoming.on("data", (chunk) => chunks.push(chunk));
        incoming.on("end", () => resolve({
          status: incoming.statusCode,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
      });
      request.once("error", reject);
      request.write("{");
    });
    assert.equal(response.status, 408);
    assert.match(JSON.parse(response.body).error, /took too long/i);
  });

  await withServer({ answer: async () => { throw new Error("/synthetic/private/account-token"); } }, async (port) => {
    const response = await send(port);
    assert.equal(response.status, 502);
    const body = await response.text();
    assert.doesNotMatch(body, /synthetic|account-token/);
    assert.match(body, /still available to retry/i);
  });
});

test("answer timeout and response size failures preserve a retryable question", async () => {
  await withServer({ answer: () => new Promise(() => {}), answerTimeoutMs: 25 }, async (port) => {
    const originalQuestion = requestBody.question;
    const response = await send(port);
    assert.equal(response.status, 504);
    assert.match((await response.json()).error, /still available to retry/i);
    assert.equal(requestBody.question, originalQuestion);
  });

  await withServer({ answer: async () => "x".repeat(12 * 1024 + 1) }, async (port) => {
    const response = await send(port);
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /unusable answer/i);
  });
});
