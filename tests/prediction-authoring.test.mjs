import assert from "node:assert/strict";
import test from "node:test";
import {
  validateBuiltCourse,
  validateManifest,
} from "../src/authoring/manifest.ts";

const prediction = {
  id: "guess-result",
  kind: "prediction",
  title: "Write a prediction",
  prompt: "prediction.md",
};

const activity = {
  id: "run-result",
  title: "Run the example",
  kind: "example",
  language: "text",
  runtime: "text-example",
  source: "example.txt",
};

function manifest(formatVersion, blocks, otherChapters = []) {
  return {
    formatVersion,
    id: "prediction-course",
    revision: 1,
    title: "Prediction course",
    chapters: [{ id: "first", title: "First", blocks }, ...otherChapters],
  };
}

function builtCourse(blocks) {
  return {
    formatVersion: 3,
    frameworkApiVersion: 1,
    id: "prediction-course",
    revision: 1,
    title: "Prediction course",
    chapters: [{ id: "first", title: "First", blocks }],
  };
}

const builtActivity = {
  id: activity.id,
  title: activity.title,
  kind: activity.kind,
  language: activity.language,
  runtime: activity.runtime,
  moduleId: "example-module",
  moduleVersion: "1.0.0",
  source: "",
  exerciseRevision: 1,
  moduleOptions: {},
};

test("prediction associations target a later module in the same chapter", () => {
  const parsed = validateManifest(
    manifest(3, [{ ...prediction, activity: activity.id }, activity]),
  );
  assert.deepEqual(parsed.chapters[0].blocks[0], {
    ...prediction,
    activity: activity.id,
  });

  for (const blocks of [
    [{ ...prediction, activity: "missing" }, activity],
    [activity, { ...prediction, activity: activity.id }],
    [
      { ...prediction, activity: "explanation" },
      { id: "explanation", kind: "prose", file: "explanation.md" },
    ],
  ]) {
    assert.throws(
      () => validateManifest(manifest(3, blocks)),
      /later module block in the same chapter/i,
    );
  }

  assert.throws(
    () =>
      validateManifest(
        manifest(
          3,
          [{ ...prediction, activity: "run-result" }],
          [
            {
              id: "second",
              title: "Second",
              blocks: [activity],
            },
          ],
        ),
      ),
    /later module block in the same chapter/i,
  );
});

test("predictions require format 3 and reject unsupported authored fields", () => {
  assert.throws(
    () => validateManifest(manifest(2, [prediction])),
    /unsupported field|formatVersion 3/i,
  );
  assert.throws(
    () =>
      validateManifest(manifest(3, [{ ...prediction, source: "wrong.txt" }])),
    /unsupported field/i,
  );
  assert.throws(
    () => validateManifest(manifest(3, [{ ...prediction, prompt: " " }])),
    /prompt/i,
  );
});

test("built prediction associations are validated before a reader consumes them", () => {
  const builtPrediction = {
    id: prediction.id,
    kind: "prediction",
    title: prediction.title,
    promptHtml: "<p>Write a prediction.</p>",
    activity: activity.id,
  };
  assert.deepEqual(
    validateBuiltCourse(builtCourse([builtPrediction, builtActivity]))
      .chapters[0].blocks[0],
    builtPrediction,
  );

  assert.throws(
    () => validateBuiltCourse(builtCourse([builtActivity, builtPrediction])),
    /later module block in the same chapter/i,
  );
  assert.throws(
    () =>
      validateBuiltCourse(
        builtCourse([
          { ...builtPrediction, activity: "missing" },
          builtActivity,
        ]),
      ),
    /later module block in the same chapter/i,
  );
});
