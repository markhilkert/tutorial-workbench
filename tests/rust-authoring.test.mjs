import assert from "node:assert/strict";
import test from "node:test";
import { rustPlaygroundAuthorModule } from "../src/modules/rust/authoring.ts";

function block(runtimeOptions) {
  return {
    id: "even-sum",
    title: "Sum the even values",
    kind: "exercise",
    language: "rust",
    runtime: "rust-playground",
    sourceReference: "even-sum.rs",
    source: "fn sum_even(limit: u32) -> u32 { (0..=limit).step_by(2).sum() }",
    runtimeOptions,
    exerciseRevision: 1,
    checkRevision: 1,
  };
}

test("Rust authoring resolves harness text into browser module options", async () => {
  const reads = [];
  const options = await rustPlaygroundAuthorModule.prepareBlock(
    block({
      harnessFile: "even-sum-tests.rs",
      expectedTests: ["checks::zero"],
    }),
    {
      async readFile(reference) {
        reads.push(reference);
        return "#[test] fn zero() {}";
      },
    },
  );

  assert.deepEqual(reads, ["even-sum-tests.rs"]);
  assert.deepEqual(options, {
    edition: "2024",
    harness: "#[test] fn zero() {}",
    expectedTests: ["checks::zero"],
  });
});

test("Rust authoring preserves explicit Check-only intent in module options", async () => {
  const options = await rustPlaygroundAuthorModule.prepareBlock(
    block({
      run: false,
      harnessFile: "greet-tests.rs",
      expectedTests: ["checks::greets"],
    }),
    { readFile: async () => "#[test] fn greets() {}" },
  );
  assert.deepEqual(options, {
    edition: "2024",
    run: false,
    harness: "#[test] fn greets() {}",
    expectedTests: ["checks::greets"],
  });
});

test("Rust authoring rejects disabled Run without Check and malformed intent", async () => {
  const noCheck = {
    ...block({ run: false }),
    checkRevision: undefined,
  };
  await assert.rejects(
    rustPlaygroundAuthorModule.prepareBlock(noCheck, {
      readFile: async () => "unused",
    }),
    /Check/i,
  );
  await assert.rejects(
    rustPlaygroundAuthorModule.prepareBlock(
      block({
        run: "false",
        harnessFile: "greet-tests.rs",
        expectedTests: ["checks::greets"],
      }),
      { readFile: async () => "unused" },
    ),
    /run/i,
  );
});

test("Rust authoring rejects invalid module options before reading the harness", async (t) => {
  const invalidOptions = [
    {
      edition: "2099",
      harnessFile: "tests.rs",
      expectedTests: ["checks::one"],
    },
    { edition: null, harnessFile: "tests.rs", expectedTests: ["checks::one"] },
    {
      edition: "2024",
      harnessFile: "tests.rs",
      expectedTests: ["checks::one"],
      extra: true,
    },
    { edition: "2024", harnessFile: "tests.rs", expectedTests: [] },
    {
      edition: "2024",
      harnessFile: "tests.rs",
      expectedTests: ["checks::one", "checks::one"],
    },
    {
      edition: "2024",
      harnessFile: "tests.rs",
      expectedTests: ["not-a-test!"],
    },
  ];

  for (const [index, options] of invalidOptions.entries()) {
    await t.test(`invalid options ${index + 1}`, async () => {
      let readCount = 0;
      await assert.rejects(
        rustPlaygroundAuthorModule.prepareBlock(block(options), {
          async readFile() {
            readCount += 1;
            return "#[test] fn one() {}";
          },
        }),
      );
      assert.equal(readCount, 0);
    });
  }
});

test("Rust authoring rejects an empty harness after confined reading", async () => {
  await assert.rejects(
    rustPlaygroundAuthorModule.prepareBlock(
      block({ harnessFile: "tests.rs", expectedTests: ["checks::one"] }),
      {
        async readFile() {
          return " \n";
        },
      },
    ),
    /harness/i,
  );
});
