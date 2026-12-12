import assert from "node:assert/strict";
import test from "node:test";
import { createBuiltCourse } from "../src/authoring/course.ts";

const manifest = {
  formatVersion: 1,
  id: "hook-context-course",
  revision: 1,
  title: "Hook context course",
  chapters: [
    {
      id: "chapter",
      title: "Chapter",
      blocks: [
        {
          id: "sample-block",
          title: "Sample block",
          kind: "example",
          language: "fixture",
          runtime: "fixture-runtime",
          source: "source.txt",
        },
      ],
    },
  ],
};

function fixtureModule(prepareBlock) {
  return {
    id: "fixture-module",
    version: "1",
    frameworkApiVersion: 1,
    runtimes: [
      {
        language: "fixture",
        runtime: "fixture-runtime",
        supportsCheck: false,
      },
    ],
    browserEntry: new URL("file:///fixture-browser.js"),
    prepareBlock,
  };
}

function buildCourse(module, readFile = async () => "source") {
  return createBuiltCourse(manifest, [module], readFile, (source) => source);
}

for (const hookKind of ["synchronous", "asynchronous"]) {
  test(`${hookKind} module preparation errors retain block context and cause`, async () => {
    const cause = new Error("fixture hook rejected the options");

    await assert.rejects(
      buildCourse(
        fixtureModule(() => {
          if (hookKind === "synchronous") throw cause;
          return Promise.reject(cause);
        }),
      ),
      (error) => {
        assert.equal(error.message, `Block "sample-block" ${cause.message}`);
        assert.equal(error.cause, cause);
        return true;
      },
    );
  });
}

test("module read errors keep an existing block prefix without duplication", async () => {
  const readError = new Error(
    'Block "sample-block" file "missing.txt" could not be read.',
  );

  await assert.rejects(
    buildCourse(
      fixtureModule((_block, context) => context.readFile("missing.txt")),
      async (reference) => {
        if (reference === "source.txt") return "source";
        throw readError;
      },
    ),
    (error) => {
      assert.equal(error, readError);
      assert.equal(
        error.message,
        'Block "sample-block" file "missing.txt" could not be read.',
      );
      return true;
    },
  );
});
