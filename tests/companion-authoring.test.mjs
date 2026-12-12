import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function run(...args) {
  return spawnSync(process.execPath, ["src/authoring/build.mjs", ...args], {
    encoding: "utf8",
  });
}

test("validate accepts a companion block and rejects a missing block before changing output", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-cards-authoring-"));
  try {
    const course = join(temporary, "lab-a");
    const output = join(temporary, "output");
    await mkdir(course);
    await writeFile(
      join(course, "course.json"),
      JSON.stringify({
        formatVersion: 3,
        id: "lab-a",
        revision: 1,
        title: "Lab A",
        chapters: [
          {
            id: "intro",
            title: "Introduction",
            blocks: [{ id: "welcome", kind: "prose", file: "welcome.md" }],
          },
        ],
      }),
    );
    await writeFile(join(course, "welcome.md"), "# Welcome\n");
    const companions = {
      version: 1,
      course_id: "lab-a",
      deck: "Lab A",
      sections: [
        {
          chapter_id: "intro",
          section_id: "welcome",
          trigger: "manual",
          cards: [
            { id: "first", front: "What is first?", back: "The introduction." },
          ],
        },
      ],
    };
    await writeFile(
      join(course, "companions.json"),
      JSON.stringify(companions),
    );
    const valid = run("validate", course);
    assert.equal(valid.status, 0, valid.stderr || valid.stdout);
    const built = run("build", course, output, "--flash-companions");
    assert.equal(built.status, 0, built.stderr || built.stdout);
    const original = await readFile(join(output, "reader.js"));
    for (const file of await readdir(output)) {
      const contents = await readFile(join(output, file));
      for (const text of ["What is first?", "The introduction."]) {
        assert.equal(
          contents.includes(text),
          false,
          `private output ${file} exposed card text`,
        );
        assert.equal(
          contents.includes(Buffer.from(text).toString("base64")),
          false,
          `private output ${file} encoded card text`,
        );
      }
    }

    companions.sections[0].section_id = "missing";
    await writeFile(
      join(course, "companions.json"),
      JSON.stringify(companions),
    );
    const invalid = run("build", course, output, "--flash-companions");
    assert.notEqual(
      invalid.status,
      0,
      "missing companion anchor must be rejected",
    );
    assert.deepEqual(await readFile(join(output, "reader.js")), original);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("companion validation rejects invalid anchors, IDs, triggers and text before output changes", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "tutorial-cards-invalid-"));
  try {
    const course = join(temporary, "lab-a");
    const output = join(temporary, "output");
    await mkdir(course);
    await writeFile(
      join(course, "course.json"),
      JSON.stringify({
        formatVersion: 3,
        id: "lab-a",
        revision: 1,
        title: "Lab A",
        chapters: [
          {
            id: "intro",
            title: "Introduction",
            blocks: [
              { id: "welcome", kind: "prose", file: "welcome.md" },
              {
                id: "download",
                kind: "checkpoint",
                title: "Download",
                instructions: "welcome.md",
                file: "fixture.bin",
              },
            ],
          },
        ],
      }),
    );
    await writeFile(join(course, "welcome.md"), "# Welcome\n");
    await writeFile(join(course, "fixture.bin"), "fixture");
    const base = {
      version: 1,
      course_id: "lab-a",
      deck: "Lab A",
      sections: [
        {
          chapter_id: "intro",
          section_id: "welcome",
          trigger: "manual",
          cards: [{ id: "first", front: "First?", back: "First answer." }],
        },
      ],
    };
    const write = (value) =>
      writeFile(join(course, "companions.json"), JSON.stringify(value));
    await write(base);
    const initial = run("build", course, output, "--flash-companions");
    assert.equal(initial.status, 0, initial.stderr || initial.stdout);
    const original = await readFile(join(output, "reader.js"));
    const invalid = [
      { ...base, course_id: "other" },
      { course_id: "lab-a", deck: "Lab A", sections: base.sections },
      { ...base, unsupported: true },
      { ...base, sections: [] },
      { ...base, sections: [{ ...base.sections[0], chapter_id: "missing" }] },
      { ...base, sections: [{ ...base.sections[0], trigger: "check" }] },
      {
        ...base,
        sections: [
          { ...base.sections[0], section_id: "download", trigger: "check" },
        ],
      },
      {
        ...base,
        sections: [
          {
            ...base.sections[0],
            cards: [
              { id: "__proto__", front: "First?", back: "First answer." },
            ],
          },
        ],
      },
      {
        ...base,
        sections: [
          {
            ...base.sections[0],
            cards: [
              { id: "constructor", front: "First?", back: "First answer." },
            ],
          },
        ],
      },
      {
        ...base,
        sections: [
          {
            ...base.sections[0],
            cards: [{ id: "first ", front: "First?", back: "First answer." }],
          },
        ],
      },
      {
        ...base,
        sections: [
          {
            ...base.sections[0],
            cards: [{ id: "first", front: " ", back: "First answer." }],
          },
        ],
      },
      {
        ...base,
        sections: [
          base.sections[0],
          { ...base.sections[0], section_id: "download" },
        ],
      },
    ];
    for (const value of invalid) {
      await write(value);
      assert.notEqual(run("validate", course).status, 0, JSON.stringify(value));
      assert.notEqual(
        run("build", course, output, "--flash-companions").status,
        0,
        JSON.stringify(value),
      );
      assert.deepEqual(await readFile(join(output, "reader.js")), original);
    }
    for (const bytes of [
      "{invalid",
      Buffer.from([0xff]),
      Buffer.alloc(1024 * 1024 + 1, 32),
    ]) {
      await writeFile(join(course, "companions.json"), bytes);
      assert.notEqual(run("validate", course).status, 0);
      assert.notEqual(
        run("build", course, output, "--flash-companions").status,
        0,
      );
      assert.deepEqual(await readFile(join(output, "reader.js")), original);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
