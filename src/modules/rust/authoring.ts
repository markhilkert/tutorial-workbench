import type {
  AuthoredModuleBlock,
  AuthoringModule,
  ModuleBuildContext,
} from "../../authoring/modules.ts";

const OPTION_NAMES = new Set([
  "edition",
  "run",
  "harnessFile",
  "expectedTests",
]);
const TEST_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*$/;
const sourceExtension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";

interface AuthoredRustOptionsBase {
  edition: "2021" | "2024";
  run?: boolean;
}

type AuthoredRustOptions = AuthoredRustOptionsBase &
  (
    | { harnessFile?: never; expectedTests?: never }
    | { harnessFile: string; expectedTests: string[] }
  );

type AuthoredRustCheckOptions = AuthoredRustOptionsBase & {
  harnessFile: string;
  expectedTests: string[];
};

export const rustPlaygroundAuthorModule: AuthoringModule = {
  id: "rust-playground",
  version: "1",
  frameworkApiVersion: 1,
  runtimes: [
    { language: "rust", runtime: "rust-playground", supportsCheck: true },
  ],
  browserEntry: new URL(`./browser${sourceExtension}`, import.meta.url),
  prepareBlock(block, context) {
    return prepareRustBlock(block, context);
  },
};

async function prepareRustBlock(
  block: AuthoredModuleBlock,
  context: ModuleBuildContext,
): Promise<{
  edition: "2021" | "2024";
  harness?: string;
  expectedTests?: string[];
}> {
  const options = validateAuthoredRustOptions(block.runtimeOptions);
  const checkOptions = options.harnessFile ? options : undefined;
  if (options.run === false && block.checkRevision === undefined) {
    throw new TypeError(
      "Rust Run can be disabled only when the block has a Check revision.",
    );
  }
  if (block.checkRevision === undefined) {
    if (checkOptions) {
      throw new TypeError(
        "Rust harnessFile and expectedTests require a block Check revision.",
      );
    }
    return {
      edition: options.edition,
      ...(options.run === undefined ? {} : { run: options.run }),
    };
  }
  if (!checkOptions) {
    throw new TypeError(
      "Rust Check requires both harnessFile and expectedTests.",
    );
  }
  const harness = await context.readFile(checkOptions.harnessFile);
  if (!harness.trim()) {
    throw new TypeError("Rust Playground harness must be a non-empty file.");
  }
  return {
    edition: options.edition,
    ...(options.run === undefined ? {} : { run: options.run }),
    harness,
    expectedTests: checkOptions.expectedTests,
  };
}

function validateAuthoredRustOptions(value: unknown): AuthoredRustOptions {
  if (value === undefined) value = {};
  if (!isRecord(value)) {
    throw new TypeError("Rust runtimeOptions must be an object.");
  }
  const unexpected = Object.keys(value).find((key) => !OPTION_NAMES.has(key));
  if (unexpected) {
    throw new TypeError(`Unknown Rust runtime option: ${unexpected}.`);
  }

  const edition = value.edition === undefined ? "2024" : value.edition;
  if (edition !== "2021" && edition !== "2024") {
    throw new TypeError("Rust edition must be 2021 or 2024.");
  }
  if (value.run !== undefined && typeof value.run !== "boolean") {
    throw new TypeError("Rust run option must be a boolean.");
  }
  const run = value.run as boolean | undefined;
  const hasHarnessFile = Object.hasOwn(value, "harnessFile");
  const hasExpectedTests = Object.hasOwn(value, "expectedTests");
  if (!hasHarnessFile && !hasExpectedTests) {
    return { edition, ...(run === undefined ? {} : { run }) };
  }
  if (!hasHarnessFile || !hasExpectedTests) {
    throw new TypeError(
      "Rust Check options require both harnessFile and expectedTests.",
    );
  }
  if (
    typeof value.harnessFile !== "string" ||
    value.harnessFile.trim() === ""
  ) {
    throw new TypeError(
      "Rust harnessFile must be a non-empty course file reference.",
    );
  }
  if (
    !Array.isArray(value.expectedTests) ||
    value.expectedTests.length === 0 ||
    value.expectedTests.some(
      (name) => typeof name !== "string" || !TEST_NAME.test(name),
    ) ||
    new Set(value.expectedTests).size !== value.expectedTests.length
  ) {
    throw new TypeError(
      "Rust expectedTests must contain unique Rust test names.",
    );
  }

  return {
    edition,
    ...(run === undefined ? {} : { run }),
    harnessFile: value.harnessFile,
    expectedTests: [...value.expectedTests],
  } satisfies AuthoredRustCheckOptions;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
