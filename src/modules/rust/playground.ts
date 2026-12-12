import type {
  CheckRequest,
  RuntimeFailure,
  RuntimeRequest,
  VerificationEvidence,
  WorkbenchRuntime,
  WorkbenchRuntimeWithCheck,
} from "../../workbench/types.ts";

const PLAYGROUND_ORIGIN = "https://play.rust-lang.org";
const REQUEST_TIMEOUT_MS = 30_000;
const EXECUTION_CHANNEL = "stable";
const EXECUTION_MODE = "debug";
const OPTION_NAMES = new Set([
  "edition",
  "run",
  "harness",
  "expectedTests",
  "fetchImpl",
]);
const TEST_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*$/;

interface RustPlaygroundOptionsBase {
  edition?: "2021" | "2024";
  fetchImpl?: typeof fetch;
}

export interface RustPlaygroundOptions extends RustPlaygroundOptionsBase {
  run?: boolean;
  harness: string;
  expectedTests: readonly string[];
}

export type RustPlaygroundCheckOptions = RustPlaygroundOptions;

export type RustPlaygroundRunOptions = RustPlaygroundOptionsBase & {
  run?: true;
  harness?: never;
  expectedTests?: never;
};

export type RustPlaygroundRuntimeOptions =
  RustPlaygroundOptions | RustPlaygroundRunOptions;

interface PlaygroundResponse {
  success: boolean;
  exitDetail: string;
  stdout: string;
  stderr: string;
  code?: string;
}

interface TestReport {
  outcomes: { name: string; status: "passed" | "failed" }[];
  passed: number;
  failed: number;
}

export function createRustPlaygroundRuntime(
  options: RustPlaygroundCheckOptions,
): WorkbenchRuntimeWithCheck;
export function createRustPlaygroundRuntime(
  options?: RustPlaygroundRunOptions,
): WorkbenchRuntime;
export function createRustPlaygroundRuntime(
  options: RustPlaygroundRuntimeOptions,
): WorkbenchRuntime;
export function createRustPlaygroundRuntime(
  options: RustPlaygroundRuntimeOptions = {},
): WorkbenchRuntime {
  const { edition, check, fetchImpl, run } = validateOptions(options);
  const runtime = {
    languageId: "rust",
    ...(run
      ? {
          run: async (request: RuntimeRequest) => {
            validateSourceRequest(request);
            const response = await execute(
              {
                code: request.source,
                crateType: "bin",
                tests: false,
                edition,
              },
              fetchImpl,
            );
            if (isFailure(response)) return response;
            if (!response.success) return executionFailure(response);
            return {
              kind: "success",
              stdout: response.stdout,
              ...(response.stderr ? { details: response.stderr } : {}),
            };
          },
        }
      : {}),
    format: async (request: RuntimeRequest) => {
      validateSourceRequest(request);
      const response = await requestPlayground(
        "format",
        {
          channel: EXECUTION_CHANNEL,
          edition,
          code: request.source,
        },
        fetchImpl,
      );
      if (isFailure(response)) return response;
      if (!response.success) return executionFailure(response);
      if (typeof response.code !== "string") {
        return {
          kind: "service-error",
          details: "Rust Playground returned an invalid format response.",
        };
      }
      return {
        kind: "success",
        source: response.code,
        ...(response.stderr ? { details: response.stderr } : {}),
      };
    },
  };
  if (!check) return runtime;

  const executionKey = createExecutionKey(
    edition,
    check.harness,
    check.expectedTests,
  );
  const checkedRuntime = {
    ...runtime,
    check: {
      executionKey,
      execute: async (request: CheckRequest) => {
        validateCheckRequest(request);
        const response = await execute(
          {
            code: `${request.source}\n\n${check.harness.trim()}\n`,
            crateType: "lib",
            tests: true,
            edition,
          },
          fetchImpl,
        );
        if (isFailure(response)) return response;

        const report = parseTestReport(response.stdout, check.expectedTests);
        const details = response.stderr || response.exitDetail;
        if (!report) {
          if (!response.success && !containsTestReport(response.stdout)) {
            return executionFailure(response);
          }
          return incompleteFailure(
            "Playground did not return a complete, coherent test report.",
            response,
          );
        }

        const passed = report.failed === 0;
        if (response.success !== passed) {
          return incompleteFailure(
            "Playground test report conflicts with its execution result.",
            response,
          );
        }

        const verification: VerificationEvidence = {
          passed,
          source: request.source,
          exerciseRevision: request.exerciseRevision,
          checkRevision: request.checkRevision,
          executionKey,
          evidence: {
            expectedTests: [...check.expectedTests],
            outcomes: report.outcomes,
            passed: report.passed,
            failed: report.failed,
          },
        };
        return {
          kind: "success",
          stdout: response.stdout,
          ...(details ? { details } : {}),
          verification,
        };
      },
    },
  };
  return checkedRuntime;
}

function validateOptions(options: RustPlaygroundRuntimeOptions): {
  edition: "2021" | "2024";
  run: boolean;
  check?: { harness: string; expectedTests: readonly string[] };
  fetchImpl: typeof fetch;
} {
  if (!isRecord(options)) {
    throw new TypeError("Rust Playground options must be an object.");
  }
  const fetchImpl = options.fetchImpl as typeof fetch | undefined;
  for (const name of Object.keys(options)) {
    if (!OPTION_NAMES.has(name)) {
      throw new TypeError(`Unknown Rust Playground option: ${name}.`);
    }
  }

  const edition = options.edition === undefined ? "2024" : options.edition;
  if (edition !== "2021" && edition !== "2024") {
    throw new TypeError("Rust edition must be 2021 or 2024.");
  }
  if (options.run !== undefined && typeof options.run !== "boolean") {
    throw new TypeError("Rust Playground run option must be a boolean.");
  }
  if (
    options.fetchImpl !== undefined &&
    typeof options.fetchImpl !== "function"
  ) {
    throw new TypeError("Rust Playground fetchImpl must be a function.");
  }

  const hasHarness = Object.hasOwn(options, "harness");
  const hasExpectedTests = Object.hasOwn(options, "expectedTests");
  if (hasHarness !== hasExpectedTests) {
    throw new TypeError(
      "Rust Playground Check options require both harness and expectedTests.",
    );
  }
  let check: { harness: string; expectedTests: readonly string[] } | undefined;
  if (hasHarness) {
    if (typeof options.harness !== "string" || !options.harness.trim()) {
      throw new TypeError(
        "Rust Playground harness must be a non-empty string.",
      );
    }
    if (
      !Array.isArray(options.expectedTests) ||
      options.expectedTests.length === 0 ||
      options.expectedTests.some(
        (name) => typeof name !== "string" || !TEST_NAME.test(name),
      ) ||
      new Set(options.expectedTests).size !== options.expectedTests.length
    ) {
      throw new TypeError(
        "Rust Playground expectedTests must contain unique Rust test names.",
      );
    }
    check = {
      harness: options.harness,
      expectedTests: Object.freeze([...options.expectedTests]),
    };
  }
  if (options.run === false && !check) {
    throw new TypeError(
      "Rust Playground Run can be disabled only when Check is configured.",
    );
  }

  return {
    edition,
    run: options.run !== false,
    ...(check ? { check } : {}),
    fetchImpl: fetchImpl ?? fetch,
  };
}

function createExecutionKey(
  edition: string,
  harness: string,
  expectedTests: readonly string[],
): string {
  const configuration = JSON.stringify({
    version: 1,
    edition,
    harness,
    expectedTests,
    channel: EXECUTION_CHANNEL,
    mode: EXECUTION_MODE,
  });
  return `rust-playground:${encodeURIComponent(configuration)}`;
}

function validateSourceRequest(request: RuntimeRequest): void {
  if (!isRecord(request) || typeof request.source !== "string") {
    throw new TypeError("Rust Playground source must be a string.");
  }
}

function validateCheckRequest(request: CheckRequest): void {
  validateSourceRequest(request);
  if (
    !Number.isSafeInteger(request.exerciseRevision) ||
    request.exerciseRevision < 0 ||
    !Number.isSafeInteger(request.checkRevision) ||
    request.checkRevision < 0
  ) {
    throw new TypeError("Rust Playground Check request has invalid identity.");
  }
}

async function execute(
  request: {
    code: string;
    crateType: "bin" | "lib";
    tests: boolean;
    edition: string;
  },
  fetchImpl: typeof fetch,
): Promise<PlaygroundResponse | RuntimeFailure> {
  return requestPlayground(
    "execute",
    {
      channel: EXECUTION_CHANNEL,
      mode: EXECUTION_MODE,
      edition: request.edition,
      crateType: request.crateType,
      tests: request.tests,
      code: request.code,
    },
    fetchImpl,
  );
}

async function requestPlayground(
  endpoint: "execute" | "format",
  body: Record<string, string | boolean>,
  fetchImpl: typeof fetch,
): Promise<PlaygroundResponse | RuntimeFailure> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const requestPromise = (async () => {
      const response = await fetchImpl(`${PLAYGROUND_ORIGIN}/${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        return {
          kind: "service-error",
          details: `Rust Playground returned HTTP ${response.status}.`,
        } satisfies RuntimeFailure;
      }

      let value: unknown;
      try {
        value = await response.json();
      } catch {
        return {
          kind: "service-error",
          details: "Rust Playground returned malformed JSON.",
        } satisfies RuntimeFailure;
      }
      if (
        !isRecord(value) ||
        typeof value.success !== "boolean" ||
        typeof value.exitDetail !== "string" ||
        typeof value.stdout !== "string" ||
        typeof value.stderr !== "string" ||
        (value.code !== undefined && typeof value.code !== "string")
      ) {
        return {
          kind: "service-error",
          details: "Rust Playground returned an invalid response.",
        } satisfies RuntimeFailure;
      }
      return {
        success: value.success,
        exitDetail: value.exitDetail,
        stdout: value.stdout,
        stderr: value.stderr,
        ...(typeof value.code === "string" ? { code: value.code } : {}),
      };
    })();
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error("Rust Playground request timed out."));
      }, REQUEST_TIMEOUT_MS);
    });
    return await Promise.race([requestPromise, timeoutPromise]);
  } catch (error) {
    if (timedOut) {
      return {
        kind: "timeout",
        details: "Rust Playground request timed out after 30 seconds.",
      };
    }
    return {
      kind: "service-error",
      details:
        error instanceof Error
          ? error.message
          : "Rust Playground request failed.",
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function isFailure(
  response: PlaygroundResponse | RuntimeFailure,
): response is RuntimeFailure {
  return "kind" in response;
}

function executionFailure(response: PlaygroundResponse): RuntimeFailure {
  return {
    kind: "execution-error",
    ...(response.stdout ? { stdout: response.stdout } : {}),
    details: [response.exitDetail, response.stderr].filter(Boolean).join("\n"),
  };
}

function incompleteFailure(
  message: string,
  response: PlaygroundResponse,
): RuntimeFailure {
  return {
    kind: "incomplete",
    ...(response.stdout ? { stdout: response.stdout } : {}),
    details: [message, response.exitDetail, response.stderr]
      .filter(Boolean)
      .join("\n"),
  };
}

function containsTestReport(stdout: string): boolean {
  return /^(?:running \d+ tests?|test \S+ \.\.\.|test result:)/m.test(stdout);
}

function parseTestReport(
  stdout: string,
  expectedTests: readonly string[],
): TestReport | undefined {
  const summaryPattern =
    /^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out; finished in .+$/;
  const testPattern = /^test (\S+) \.\.\. (ok|FAILED|ignored(?:,.*)?)$/;
  const lines = stdout.replace(/\r\n?/g, "\n").split("\n");
  const sections: {
    summary: RegExpExecArray;
    outcomes: { name: string; status: string }[];
  }[] = [];
  const seenNames = new Set<string>();

  let index = 0;
  while (index < lines.length) {
    if (lines[index].trim() === "") {
      index += 1;
      continue;
    }

    const running = /^running (\d+) tests?$/.exec(lines[index]);
    if (!running) return undefined;

    const runningCount = Number(running[1]);
    const content: string[] = [];
    index += 1;
    let summary: RegExpExecArray | null = null;
    while (index < lines.length) {
      if (lines[index].startsWith("test result:")) {
        summary = summaryPattern.exec(lines[index]);
        if (!summary) return undefined;
        index += 1;
        break;
      }
      if (/^(?:running\b|test result\b)/.test(lines[index])) {
        return undefined;
      }
      content.push(lines[index]);
      index += 1;
    }
    if (!summary) return undefined;

    const outcomes: { name: string; status: string }[] = [];
    let hasFailureDetails = false;
    for (const line of content) {
      if (line.trim() === "") continue;
      const test = testPattern.exec(line);
      if (test) {
        if (hasFailureDetails || seenNames.has(test[1])) return undefined;
        seenNames.add(test[1]);
        outcomes.push({ name: test[1], status: test[2] });
        continue;
      }
      if (line.startsWith("test ")) return undefined;
      if (line === "failures:" && summary[1] === "FAILED") {
        hasFailureDetails = true;
        continue;
      }
      if (!hasFailureDetails) return undefined;
    }

    const [passed, failed, ignored, measured, filtered] = summary
      .slice(2, 7)
      .map(Number);
    const hasTests = outcomes.length > 0;
    if (
      !Number.isSafeInteger(runningCount) ||
      runningCount !== outcomes.length ||
      ignored !== 0 ||
      measured !== 0 ||
      filtered !== 0 ||
      passed + failed !== outcomes.length ||
      passed !== outcomes.filter(({ status }) => status === "ok").length ||
      failed !== outcomes.filter(({ status }) => status === "FAILED").length ||
      outcomes.some(({ status }) => status !== "ok" && status !== "FAILED") ||
      (summary[1] === "ok") !== (failed === 0) ||
      (!hasTests &&
        (summary[1] !== "ok" ||
          passed !== 0 ||
          failed !== 0 ||
          content.some((line) => line.trim() !== "")))
    ) {
      return undefined;
    }

    sections.push({ summary, outcomes });
  }

  const nonemptySections = sections.filter(
    ({ outcomes }) => outcomes.length > 0,
  );
  if (nonemptySections.length !== 1) return undefined;

  const [{ outcomes }] = nonemptySections;
  const names = outcomes.map(({ name }) => name);
  if (
    names.length !== expectedTests.length ||
    expectedTests.some((name) => !names.includes(name))
  ) {
    return undefined;
  }

  const summary = nonemptySections[0].summary;
  return {
    outcomes: outcomes.map(({ name, status }) => ({
      name,
      status: status === "ok" ? "passed" : "failed",
    })),
    passed: Number(summary[2]),
    failed: Number(summary[3]),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
