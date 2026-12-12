import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  companionCatalogMetadata,
  validateCompanionCatalog,
} from "../src/authoring/companionCatalog.ts";

const course = {
  formatVersion: 3,
  frameworkApiVersion: 1,
  id: "lab-a",
  revision: 1,
  title: "Lab A",
  chapters: [
    {
      id: "intro",
      title: "Introduction",
      blocks: [
        { id: "welcome", kind: "prose", html: "" },
        {
          id: "build",
          kind: "exercise",
          language: "rust",
          runtime: "playground",
          moduleId: "rust",
          moduleVersion: "1",
          source: "",
          exerciseRevision: 1,
          checkRevision: 1,
          moduleOptions: {},
        },
        {
          id: "download",
          kind: "checkpoint",
          title: "Download",
          instructionsHtml: "",
          filename: "fixture.zip",
          size: 0,
          contentBase64: "",
        },
      ],
    },
  ],
};

function section(sectionId, trigger, cardId = "first") {
  return {
    chapter_id: "intro",
    section_id: sectionId,
    trigger,
    cards: [{ id: cardId, front: "What?", back: "This." }],
  };
}

function catalog(sections) {
  return { version: 1, course_id: "lab-a", deck: "Lab A", sections };
}

test("companion metadata retains section triggers but omits card text", () => {
  const validated = validateCompanionCatalog(
    catalog([section("welcome", "manual"), section("build", "check", "second")]),
    course,
  );

  assert.deepEqual(companionCatalogMetadata(validated), {
    course_id: "lab-a",
    deck: "Lab A",
    sections: [
      { chapter_id: "intro", section_id: "welcome", trigger: "manual" },
      { chapter_id: "intro", section_id: "build", trigger: "check" },
    ],
  });
  assert.equal("cards" in companionCatalogMetadata(validated).sections[0], false);
});

test("companion validation rejects reserved IDs, invalid triggers, malformed text and reused cards", () => {
  const invalidCatalogs = [
    catalog([section("welcome", "manual", "constructor")]),
    catalog([section("build", "manual")]),
    catalog([section("download", "check")]),
    catalog([
      section("welcome", "manual"),
      section("build", "check", "first"),
    ]),
    catalog([{
      ...section("welcome", "manual"),
      cards: [{ id: "prototype", front: "What?", back: "This." }],
    }]),
    catalog([{
      ...section("welcome", "manual"),
      cards: [{ id: "x".repeat(65), front: "What?", back: "This." }],
    }]),
    catalog([{
      ...section("welcome", "manual"),
      cards: [{ id: "first", front: "\u0000", back: "This." }],
    }]),
    catalog([{
      ...section("welcome", "manual"),
      cards: [{ id: "first", front: "What?", back: "\ud800" }],
    }]),
  ];

  for (const candidate of invalidCatalogs) {
    assert.throws(() => validateCompanionCatalog(candidate, course));
  }
});

test("companions.json rejects duplicate keys after parsing JSON", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-companion-duplicate-key-"));
  const courseRoot = join(temporary, "course");
  try {
    await mkdir(courseRoot);
    await writeFile(
      join(courseRoot, "course.json"),
      JSON.stringify({
        formatVersion: 3,
        id: "lab-a",
        revision: 1,
        title: "Lab A",
        chapters: [{
          id: "intro",
          title: "Introduction",
          blocks: [{ id: "welcome", kind: "prose", file: "welcome.md" }],
        }],
      }),
    );
    await writeFile(join(courseRoot, "welcome.md"), "# Welcome\n");
    await writeFile(
      join(courseRoot, "companions.json"),
      '{"version":1,"version":1,"course_id":"lab-a","deck":"Lab A","sections":[{"chapter_id":"intro","section_id":"welcome","trigger":"manual","cards":[{"id":"first","front":"What?","back":"This."}]}]}',
    );

    const result = spawnSync(
      process.execPath,
      ["src/authoring/build.mjs", "validate", courseRoot],
      { encoding: "utf8" },
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /duplicate object keys/);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
