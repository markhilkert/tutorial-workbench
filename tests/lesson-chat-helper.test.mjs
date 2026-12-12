import assert from "node:assert/strict";
import test from "node:test";
import {
  buildLessonChatContext,
  isLessonChatOriginAvailable,
  lessonChatPreferenceKey,
  maximumLessonChatContextBytes,
  maximumLessonChatQuestionBytes,
  maximumLessonChatTurnBytes,
  maximumLessonChatTurns,
  normalizeLessonChatTurns,
  readLessonChatPreference,
  sendLessonChatQuestion,
  writeLessonChatPreference,
} from "../src/authoring/lessonChat.ts";

const request = {
  courseId: "sample-course",
  chapterId: "practice",
  blockId: "activity",
  question: "Why did this happen?",
  context: "Visible lesson content.",
  turns: [],
};

function utf8Length(value) {
  return new TextEncoder().encode(value).byteLength;
}

test("chat is available on HTTPS and loopback HTTP, but not arbitrary HTTP or file URLs", () => {
  assert.equal(
    isLessonChatOriginAvailable(true, "https:", "tutorial.example"),
    true,
  );
  assert.equal(isLessonChatOriginAvailable(true, "http:", "localhost"), true);
  assert.equal(isLessonChatOriginAvailable(true, "http:", "127.0.0.1"), true);
  assert.equal(
    isLessonChatOriginAvailable(true, "http:", "127.255.255.255"),
    true,
  );
  assert.equal(isLessonChatOriginAvailable(true, "http:", "[::1]"), true);
  assert.equal(
    isLessonChatOriginAvailable(true, "http:", "127.999.0.1"),
    false,
  );
  assert.equal(
    isLessonChatOriginAvailable(true, "http:", "tutorial.example"),
    false,
  );
  assert.equal(isLessonChatOriginAvailable(true, "file:", ""), false);
  assert.equal(
    isLessonChatOriginAvailable(false, "https:", "tutorial.example"),
    false,
  );
});

test("global chat preference defaults on and fails closed when storage cannot be read or written", () => {
  const values = new Map();
  const storage = {
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, value);
    },
  };

  assert.deepEqual(readLessonChatPreference(storage), {
    enabled: true,
    available: true,
  });
  assert.deepEqual(writeLessonChatPreference(storage, false), {
    enabled: false,
    available: true,
  });
  assert.equal(values.get(lessonChatPreferenceKey), "disabled");
  assert.equal(readLessonChatPreference(storage).enabled, false);
  assert.equal(readLessonChatPreference(null).enabled, false);
  assert.equal(
    readLessonChatPreference({
      getItem() {
        throw new Error("private");
      },
    }).available,
    false,
  );
  assert.equal(
    writeLessonChatPreference(
      {
        setItem() {
          throw new Error("private");
        },
      },
      true,
    ).enabled,
    false,
  );
});

test("transport uses the fixed same-origin route and bounds the exact payload fields", async () => {
  let captured;
  const answer = await sendLessonChatQuestion(
    {
      ...request,
      context: "🧭".repeat(maximumLessonChatContextBytes),
      turns: Array.from({ length: maximumLessonChatTurns + 4 }, (_, index) => ({
        role: index % 2 === 0 ? "user" : "assistant",
        content: `${index}:` + "🪶".repeat(maximumLessonChatTurnBytes),
      })),
    },
    {
      fetcher: async (url, options) => {
        captured = { url, options };
        return new Response(JSON.stringify({ answer: "Try a smaller row." }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
  );

  assert.equal(answer, "Try a smaller row.");
  assert.equal(captured.url, "/api/lesson-chat");
  assert.equal(captured.options.method, "POST");
  assert.equal(captured.options.mode, "same-origin");
  assert.equal(captured.options.credentials, "omit");
  assert.equal(captured.options.headers["content-type"], "application/json");
  const payload = JSON.parse(captured.options.body);
  assert.deepEqual(Object.keys(payload).sort(), [
    "blockId",
    "chapterId",
    "context",
    "courseId",
    "question",
    "turns",
  ]);
  assert.ok(utf8Length(payload.context) <= maximumLessonChatContextBytes);
  assert.ok(payload.turns.length <= maximumLessonChatTurns);
  assert.ok(
    payload.turns.every(
      (turn) => utf8Length(turn.content) <= maximumLessonChatTurnBytes,
    ),
  );
  assert.ok(
    payload.turns.reduce(
      (total, turn) => total + utf8Length(turn.content),
      0,
    ) <= maximumLessonChatContextBytes,
  );

  let called = false;
  await assert.rejects(
    sendLessonChatQuestion(
      { ...request, question: "🧩".repeat(maximumLessonChatQuestionBytes) },
      { fetcher: async () => (called = true) },
    ),
    /too long/i,
  );
  assert.equal(called, false);
});

test("context truncation preserves the full submitted prediction at the service byte limit", () => {
  const prediction = "P".repeat(maximumLessonChatContextBytes - 1_000);
  const course = {
    formatVersion: 3,
    frameworkApiVersion: 1,
    id: "sample-course",
    revision: 1,
    title: "Sample",
    chapters: [
      {
        id: "practice",
        title: "Practice",
        blocks: [
          {
            id: "opening",
            kind: "prose",
            html: `<p>${"Earlier lesson. ".repeat(200)}</p>`,
          },
          {
            id: "activity",
            title: "Run the activity",
            kind: "example",
            language: "text",
            runtime: "local",
            moduleId: "sample",
            moduleVersion: "1",
            source: "starter source",
            exerciseRevision: 1,
            moduleOptions: null,
          },
        ],
      },
    ],
  };
  const context = buildLessonChatContext({
    course,
    chapterId: "practice",
    blockId: "activity",
    submitted: { source: "submitted source", result: "visible result" },
    predictions: [{ id: "guess", title: "Prediction", text: prediction }],
    activitySnapshots: new Map(),
    usedChatBlockIds: new Set(),
  });

  assert.ok(utf8Length(context) <= maximumLessonChatContextBytes);
  assert.ok(context.includes(`Prediction (Prediction):\n${prediction}`));
  assert.ok(context.includes("Current submitted source:\nsubmitted source"));
  assert.ok(context.includes("Current visible result:\nvisible result"));
});
