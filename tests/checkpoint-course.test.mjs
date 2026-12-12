import assert from "node:assert/strict";
import test from "node:test";
import { createBuiltCourse } from "../src/authoring/course.ts";
import {
  validateBuiltCourse,
  validateManifest,
} from "../src/authoring/manifest.ts";
import { renderMarkdown } from "../src/authoring/markdown.mjs";

const checkpoint = {
  id: "row-codec",
  kind: "checkpoint",
  title: "Download <row codec>",
  instructions: "checkpoint.md",
  file: "downloads/row-codec.html",
};

function manifest(formatVersion, blocks) {
  return {
    formatVersion,
    id: "checkpoint-course",
    revision: 1,
    title: "Checkpoint course",
    chapters: [{ id: "basics", title: "Basics", blocks }],
  };
}

test("checkpoint authoring is strict and requires format 3", () => {
  const parsed = validateManifest(manifest(3, [checkpoint]));
  assert.equal(parsed.chapters[0].blocks[0].kind, "checkpoint");

  for (const formatVersion of [1, 2]) {
    assert.throws(
      () => validateManifest(manifest(formatVersion, [checkpoint])),
      /format 3|checkpoint/i,
    );
  }

  for (const invalid of [
    { ...checkpoint, unexpected: true },
    { ...checkpoint, file: "" },
    { ...checkpoint, instructions: "" },
    { ...checkpoint, title: "  " },
  ]) {
    assert.throws(() => validateManifest(manifest(3, [invalid])));
  }
});

test("a prediction is a language-neutral authored block with a validated prompt", async () => {
  const prediction = {
    id: "guess-result",
    kind: "prediction",
    title: "What will print?",
    prompt: "prediction.md",
  };
  const built = await createBuiltCourse(
    manifest(3, [prediction]),
    [],
    async (reference) => {
      assert.equal(reference, "prediction.md");
      return "Predict the output of `6 * 7`.";
    },
    renderMarkdown,
  );
  assert.deepEqual(validateBuiltCourse(built).chapters[0].blocks[0], {
    id: "guess-result",
    kind: "prediction",
    title: "What will print?",
    promptHtml: "<p>Predict the output of <code>6 * 7</code>.</p>\n",
  });
  for (const invalid of [
    { ...prediction, prompt: "" },
    { ...prediction, title: "" },
    { ...prediction, source: "prediction.md" },
  ]) {
    assert.throws(() => validateManifest(manifest(3, [invalid])));
  }
});

test("text-only direct authoring callers keep the existing four-argument API", async () => {
  const proseManifest = manifest(2, [
    { id: "intro", kind: "prose", file: "intro.md" },
  ]);
  const built = await createBuiltCourse(
    proseManifest,
    [],
    async (reference, context) => {
      assert.equal(reference, "intro.md");
      assert.equal(context, 'Block "intro"');
      return "Introduction";
    },
    () => "<p>Rendered introduction</p>",
  );

  assert.equal(built.formatVersion, 2);
  assert.equal(
    built.chapters[0].blocks[0].html,
    "<p>Rendered introduction</p>",
  );
});

test("checkpoint authoring reads opaque bytes through its explicit binary reader", async () => {
  const payload = Uint8Array.from([
    0, 255, 60, 104, 49, 62, 33, 60, 47, 104, 49, 62,
  ]);
  const textReads = [];
  const binaryReads = [];
  const built = await createBuiltCourse(
    manifest(3, [checkpoint]),
    [],
    async (reference, context) => {
      textReads.push({ reference, context });
      assert.equal(reference, "checkpoint.md");
      return "Keep these **exact bytes**.";
    },
    renderMarkdown,
    async (reference, context, maxBytes) => {
      binaryReads.push({ reference, context, maxBytes });
      assert.equal(reference, "downloads/row-codec.html");
      return payload;
    },
  );

  assert.deepEqual(textReads, [
    { reference: "checkpoint.md", context: 'Block "row-codec" instructions' },
  ]);
  assert.deepEqual(binaryReads, [
    {
      reference: "downloads/row-codec.html",
      context: 'Block "row-codec"',
      maxBytes: 16 * 1024 * 1024,
    },
  ]);
  assert.deepEqual(built.chapters[0].blocks[0], {
    id: "row-codec",
    kind: "checkpoint",
    title: "Download <row codec>",
    instructionsHtml: "<p>Keep these <strong>exact bytes</strong>.</p>\n",
    filename: "row-codec.html",
    size: payload.byteLength,
    contentBase64: Buffer.from(payload).toString("base64"),
  });
  assert.deepEqual(validateBuiltCourse(built), built);
});

test("a text-only authoring callback cannot silently read checkpoint files", async () => {
  await assert.rejects(
    createBuiltCourse(
      manifest(3, [checkpoint]),
      [],
      async () => "text only",
      renderMarkdown,
    ),
    /explicit binary file reader/i,
  );
});
