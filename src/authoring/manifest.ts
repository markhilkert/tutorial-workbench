import type { ModuleBlockKind, ModuleJsonValue } from "./modules.ts";
import {
  isSafeCheckpointFilename,
  MAX_CHECKPOINT_BYTES,
} from "./checkpoint.ts";

export interface ProseManifestBlock {
  id: string;
  kind: "prose";
  file: string;
}

export interface PredictionManifestBlock {
  id: string;
  kind: "prediction";
  title: string;
  prompt: string;
  activity?: string;
}

export interface CheckpointManifestBlock {
  id: string;
  kind: "checkpoint";
  title: string;
  instructions: string;
  file: string;
}

export interface ModuleManifestBlock {
  id: string;
  title: string;
  kind: ModuleBlockKind;
  language: string;
  runtime: string;
  source: string;
  runtimeOptions?: unknown;
  exerciseRevision?: number;
  checkRevision?: number;
  guidance?: ManifestExerciseGuidance;
}

export interface ManifestExerciseGuidance {
  revision: number;
  hints: ManifestGuidanceHint[];
  solution: ManifestGuidanceSolution;
}

export interface ManifestGuidanceHint {
  id: string;
  title: string;
  file: string;
}

export interface ManifestGuidanceSolution {
  source: string;
  explanation: string;
}

export type ManifestBlock =
  | ProseManifestBlock
  | PredictionManifestBlock
  | ModuleManifestBlock
  | CheckpointManifestBlock;

export interface ManifestChapter {
  id: string;
  title: string;
  blocks: ManifestBlock[];
}

export interface CourseManifest {
  formatVersion: 1 | 2 | 3;
  id: string;
  revision: number;
  title: string;
  chapters: ManifestChapter[];
}

export interface BuiltProseBlock {
  id: string;
  kind: "prose";
  html: string;
}

export interface BuiltPredictionBlock {
  id: string;
  kind: "prediction";
  title: string;
  promptHtml: string;
  activity?: string;
}

export interface BuiltCheckpointBlock {
  id: string;
  kind: "checkpoint";
  title: string;
  instructionsHtml: string;
  filename: string;
  size: number;
  contentBase64: string;
}

export interface BuiltModuleBlock {
  id: string;
  title: string;
  kind: ModuleBlockKind;
  language: string;
  runtime: string;
  moduleId: string;
  moduleVersion: string;
  source: string;
  exerciseRevision: number;
  checkRevision?: number;
  moduleOptions: ModuleJsonValue;
  guidance?: BuiltExerciseGuidance;
}

export interface BuiltExerciseGuidance {
  revision: number;
  hints: BuiltGuidanceHint[];
  solution: BuiltGuidanceSolution;
}

export interface BuiltGuidanceHint {
  id: string;
  title: string;
  html: string;
}

export interface BuiltGuidanceSolution {
  source: string;
  explanationHtml: string;
}

export type BuiltBlock =
  | BuiltProseBlock
  | BuiltPredictionBlock
  | BuiltModuleBlock
  | BuiltCheckpointBlock;

export interface BuiltChapter {
  id: string;
  title: string;
  blocks: BuiltBlock[];
}

export interface BuiltCourse {
  formatVersion: 1 | 2 | 3;
  frameworkApiVersion: 1;
  id: string;
  revision: number;
  title: string;
  chapters: BuiltChapter[];
}

export function serializeBuiltCourse(course: BuiltCourse): string {
  return `${JSON.stringify(course, null, 2)}\n`;
}

function fail(message: string): never {
  throw new Error(message);
}

function expectObject(
  value: unknown,
  context: string,
  allowedKeys: readonly string[],
): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(`${context} must be an object.`);
  }
  const unexpected = Object.keys(value).find(
    (key) => !allowedKeys.includes(key),
  );
  if (unexpected) fail(`${context} has unsupported field "${unexpected}".`);
}

function expectArray(
  value: unknown,
  context: string,
): asserts value is unknown[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail(`${context} must be a non-empty array.`);
  }
}

function expectText(value: unknown, context: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    fail(`${context} must be a non-empty string.`);
  }
  return value;
}

function expectId(value: unknown, context: string): string {
  const id = expectText(value, context);
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(id)) {
    fail(`${context} must use lowercase letters, numbers, and hyphens.`);
  }
  return id;
}

function expectRevision(value: unknown, context: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    fail(`${context} must be a positive safe integer.`);
  }
  return value;
}

function expectNonnegativeInteger(value: unknown, context: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail(`${context} must be a non-negative safe integer.`);
  }
  return value;
}

function expectCheckpointManifestBlock(
  value: unknown,
  context: string,
): CheckpointManifestBlock {
  expectObject(value, context, ["id", "kind", "title", "instructions", "file"]);
  return {
    id: expectId(value.id, `${context} id`),
    kind: "checkpoint",
    title: expectText(value.title, `${context} title`),
    instructions: expectText(value.instructions, `${context} instructions`),
    file: expectText(value.file, `${context} file`),
  };
}

function expectCheckpointBuiltBlock(
  value: unknown,
  context: string,
  remainingBytes: number,
): BuiltCheckpointBlock {
  expectObject(value, context, [
    "id",
    "kind",
    "title",
    "instructionsHtml",
    "filename",
    "size",
    "contentBase64",
  ]);
  const filename = expectText(value.filename, `${context} filename`);
  if (!isSafeCheckpointFilename(filename)) {
    fail(`${context} filename must be a safe portable filename.`);
  }
  const size = expectNonnegativeInteger(value.size, `${context} size`);
  if (size > remainingBytes) {
    fail("Built course checkpoint payloads exceed the 16 MiB size limit.");
  }
  if (typeof value.contentBase64 !== "string") {
    fail(`${context} content must be valid base64 data.`);
  }
  const maximumEncodedLength = 4 * Math.ceil(remainingBytes / 3);
  if (value.contentBase64.length > maximumEncodedLength) {
    fail("Built course checkpoint payloads exceed the 16 MiB size limit.");
  }
  const expectedEncodedLength = 4 * Math.ceil(size / 3);
  if (value.contentBase64.length !== expectedEncodedLength) {
    fail(`${context} encoded length does not match its declared size.`);
  }
  const contentBase64 = expectBase64(value.contentBase64, `${context} content`);
  if (base64ByteLength(contentBase64) !== size) {
    fail(`${context} size does not match its encoded checkpoint content.`);
  }
  return {
    id: expectId(value.id, `${context} id`),
    kind: "checkpoint",
    title: expectText(value.title, `${context} title`),
    instructionsHtml: expectString(
      value.instructionsHtml,
      `${context} instructions HTML`,
    ),
    filename,
    size,
    contentBase64,
  };
}

function expectPredictionManifestBlock(
  value: unknown,
  context: string,
): PredictionManifestBlock {
  expectObject(value, context, ["id", "kind", "title", "prompt", "activity"]);
  return {
    id: expectId(value.id, `${context} id`),
    kind: "prediction",
    title: expectText(value.title, `${context} title`),
    prompt: expectText(value.prompt, `${context} prompt`),
    ...(value.activity !== undefined
      ? { activity: expectId(value.activity, `${context} activity`) }
      : {}),
  };
}

function expectPredictionBuiltBlock(
  value: unknown,
  context: string,
): BuiltPredictionBlock {
  expectObject(value, context, [
    "id",
    "kind",
    "title",
    "promptHtml",
    "activity",
  ]);
  return {
    id: expectId(value.id, `${context} id`),
    kind: "prediction",
    title: expectText(value.title, `${context} title`),
    promptHtml: expectString(value.promptHtml, `${context} prompt HTML`),
    ...(value.activity !== undefined
      ? { activity: expectId(value.activity, `${context} activity`) }
      : {}),
  };
}

function expectBase64(value: unknown, context: string): string {
  if (typeof value !== "string" || value.length % 4 !== 0) {
    fail(`${context} must be valid base64 data.`);
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const contentLength = value.length - padding;
  for (let index = 0; index < contentLength; index += 1) {
    if (!isBase64Character(value.charCodeAt(index))) {
      fail(`${context} must be valid base64 data.`);
    }
  }
  if (
    padding === 2 &&
    (base64Value(value.charCodeAt(contentLength - 1)) & 15) !== 0
  ) {
    fail(`${context} must use canonical base64 padding.`);
  }
  if (
    padding === 1 &&
    (base64Value(value.charCodeAt(contentLength - 1)) & 3) !== 0
  ) {
    fail(`${context} must use canonical base64 padding.`);
  }
  return value;
}

function isBase64Character(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 43 ||
    code === 47
  );
}

function base64Value(code: number): number {
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 97 + 26;
  if (code >= 48 && code <= 57) return code - 48 + 52;
  return code === 43 ? 62 : 63;
}

function base64ByteLength(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

function expectModuleBlock(
  value: unknown,
  context: string,
  formatVersion: CourseManifest["formatVersion"],
): ModuleManifestBlock {
  const allowedKeys = [
    "id",
    "title",
    "kind",
    "language",
    "runtime",
    "source",
    "runtimeOptions",
    "exerciseRevision",
    "checkRevision",
  ];
  if (formatVersion >= 2) allowedKeys.push("guidance");
  expectObject(value, context, allowedKeys);
  if (
    value.kind !== "example" &&
    value.kind !== "exercise" &&
    value.kind !== "lab"
  ) {
    fail(`${context} kind must be example, exercise, lab, or prose.`);
  }
  const block: ModuleManifestBlock = {
    id: expectId(value.id, `${context} id`),
    title: expectText(value.title, `${context} title`),
    kind: value.kind,
    language: expectText(value.language, `${context} language`),
    runtime: expectText(value.runtime, `${context} runtime`),
    source: expectText(value.source, `${context} source`),
  };
  if (value.runtimeOptions !== undefined)
    block.runtimeOptions = value.runtimeOptions;
  if (value.exerciseRevision !== undefined) {
    block.exerciseRevision = expectRevision(
      value.exerciseRevision,
      `${context} exercise revision`,
    );
  }
  if (value.checkRevision !== undefined) {
    block.checkRevision = expectRevision(
      value.checkRevision,
      `${context} Check revision`,
    );
  }
  if (value.guidance !== undefined) {
    if (value.kind !== "exercise") {
      fail(`${context} guidance is only supported on exercise blocks.`);
    }
    block.guidance = validateManifestGuidance(
      value.guidance,
      `${context} guidance`,
    );
  }
  return block;
}

function validateManifestGuidance(
  value: unknown,
  context: string,
): ManifestExerciseGuidance {
  expectObject(value, context, ["revision", "hints", "solution"]);
  const revision = expectRevision(value.revision, `${context} revision`);
  expectArray(value.hints, `${context} hints`);
  const hintIds = new Set<string>();
  const hints = value.hints.map((hint, index): ManifestGuidanceHint => {
    const hintContext = `${context} hint ${index + 1}`;
    expectObject(hint, hintContext, ["id", "title", "file"]);
    const id = expectId(hint.id, `${hintContext} id`);
    if (hintIds.has(id)) fail(`${context} has duplicate hint id "${id}".`);
    hintIds.add(id);
    return {
      id,
      title: expectText(hint.title, `${hintContext} title`),
      file: expectText(hint.file, `${hintContext} file`),
    };
  });
  expectObject(value.solution, `${context} solution`, [
    "source",
    "explanation",
  ]);
  return {
    revision,
    hints,
    solution: {
      source: expectText(value.solution.source, `${context} solution source`),
      explanation: expectText(
        value.solution.explanation,
        `${context} solution explanation`,
      ),
    },
  };
}

export function validateManifest(value: unknown): CourseManifest {
  expectObject(value, "course.json", [
    "formatVersion",
    "id",
    "revision",
    "title",
    "chapters",
  ]);
  if (
    value.formatVersion !== 1 &&
    value.formatVersion !== 2 &&
    value.formatVersion !== 3
  ) {
    fail("course.json formatVersion must be 1, 2, or 3.");
  }

  const course: CourseManifest = {
    formatVersion: value.formatVersion,
    id: expectId(value.id, "Course id"),
    revision: expectRevision(value.revision, "Course revision"),
    title: expectText(value.title, "Course title"),
    chapters: [],
  };
  expectArray(value.chapters, "Course chapters");

  const chapterIds = new Set<string>();
  const blockIds = new Set<string>();
  course.chapters = value.chapters.map((chapter, chapterIndex) => {
    const chapterContext = `Chapter ${chapterIndex + 1}`;
    expectObject(chapter, chapterContext, ["id", "title", "blocks"]);
    const id = expectId(chapter.id, `${chapterContext} id`);
    if (chapterIds.has(id)) fail(`Duplicate chapter id "${id}".`);
    chapterIds.add(id);
    const title = expectText(chapter.title, `${chapterContext} title`);
    expectArray(chapter.blocks, `${chapterContext} blocks`);

    const blocks = chapter.blocks.map((value, blockIndex): ManifestBlock => {
      const context = `${chapterContext} block ${blockIndex + 1}`;
      const allowedKeys = [
        "id",
        "title",
        "kind",
        "file",
        "instructions",
        "language",
        "runtime",
        "source",
        "runtimeOptions",
        "exerciseRevision",
        "checkRevision",
      ];
      if (course.formatVersion >= 2) allowedKeys.push("guidance");
      if (course.formatVersion >= 3) {
        allowedKeys.push("prompt", "activity");
      }
      expectObject(value, context, allowedKeys);
      const id = expectId(value.id, `${context} id`);
      if (blockIds.has(id)) fail(`Duplicate block id "${id}".`);
      blockIds.add(id);
      if (value.kind === "prose") {
        expectObject(value, context, ["id", "kind", "file"]);
        return {
          id,
          kind: "prose",
          file: expectText(value.file, `${context} file`),
        };
      }
      if (value.kind === "prediction") {
        if (course.formatVersion !== 3) {
          fail(`${context} prediction blocks require formatVersion 3.`);
        }
        return expectPredictionManifestBlock(value, context);
      }
      if (value.kind === "checkpoint") {
        if (course.formatVersion !== 3) {
          fail(`${context} checkpoint blocks require formatVersion 3.`);
        }
        return expectCheckpointManifestBlock(value, context);
      }
      return expectModuleBlock(value, context, course.formatVersion);
    });

    return { id, title, blocks };
  });

  for (const chapter of course.chapters) {
    for (const [index, block] of chapter.blocks.entries()) {
      if (block.kind !== "prediction" || block.activity === undefined) continue;
      const activityIndex = chapter.blocks.findIndex(
        (candidate) => candidate.id === block.activity,
      );
      const activity = chapter.blocks[activityIndex];
      if (
        activityIndex <= index ||
        !activity ||
        activity.kind === "prose" ||
        activity.kind === "prediction" ||
        activity.kind === "checkpoint"
      ) {
        fail(
          `Prediction block "${block.id}" activity must name a later module block in the same chapter.`,
        );
      }
    }
  }

  return course;
}

export function validateBuiltCourse(value: unknown): BuiltCourse {
  expectObject(value, "Built course", [
    "formatVersion",
    "frameworkApiVersion",
    "id",
    "revision",
    "title",
    "chapters",
  ]);
  if (
    (value.formatVersion !== 1 &&
      value.formatVersion !== 2 &&
      value.formatVersion !== 3) ||
    value.frameworkApiVersion !== 1
  ) {
    fail("Built course uses an unsupported format or framework API version.");
  }
  const formatVersion = value.formatVersion;
  let totalCheckpointBytes = 0;
  expectArray(value.chapters, "Built course chapters");
  const chapterIds = new Set<string>();
  const blockIds = new Set<string>();
  const chapters = value.chapters.map((chapter, chapterIndex) => {
    const context = `Built chapter ${chapterIndex + 1}`;
    expectObject(chapter, context, ["id", "title", "blocks"]);
    const id = expectId(chapter.id, `${context} id`);
    if (chapterIds.has(id)) fail(`Duplicate built chapter id "${id}".`);
    chapterIds.add(id);
    const title = expectText(chapter.title, `${context} title`);
    expectArray(chapter.blocks, `${context} blocks`);
    const blocks = chapter.blocks.map((block, blockIndex): BuiltBlock => {
      const blockContext = `${context} block ${blockIndex + 1}`;
      if (!block || typeof block !== "object" || Array.isArray(block)) {
        fail(`${blockContext} must be an object.`);
      }
      const record = block as Record<string, unknown>;
      if (record.kind === "prose") {
        expectObject(record, blockContext, ["id", "kind", "html"]);
        const blockId = expectId(record.id, `${blockContext} id`);
        if (blockIds.has(blockId))
          fail(`Duplicate built block id "${blockId}".`);
        blockIds.add(blockId);
        return {
          id: blockId,
          kind: "prose",
          html: expectString(record.html, `${blockContext} html`),
        };
      }

      if (record.kind === "prediction") {
        if (formatVersion !== 3) {
          fail(`${blockContext} prediction blocks require built format 3.`);
        }
        const block = expectPredictionBuiltBlock(record, blockContext);
        if (blockIds.has(block.id)) {
          fail(`Duplicate built block id "${block.id}".`);
        }
        blockIds.add(block.id);
        return block;
      }

      if (record.kind === "checkpoint") {
        if (formatVersion !== 3) {
          fail(`${blockContext} checkpoint blocks require built format 3.`);
        }
        const block = expectCheckpointBuiltBlock(
          record,
          blockContext,
          MAX_CHECKPOINT_BYTES - totalCheckpointBytes,
        );
        totalCheckpointBytes += block.size;
        const blockId = block.id;
        if (blockIds.has(blockId)) {
          fail(`Duplicate built block id "${blockId}".`);
        }
        blockIds.add(blockId);
        return block;
      }

      const allowedKeys = [
        "id",
        "title",
        "kind",
        "language",
        "runtime",
        "moduleId",
        "moduleVersion",
        "source",
        "exerciseRevision",
        "checkRevision",
        "moduleOptions",
      ];
      if (formatVersion >= 2) allowedKeys.push("guidance");
      expectObject(record, blockContext, allowedKeys);
      const blockId = expectId(record.id, `${blockContext} id`);
      if (blockIds.has(blockId)) fail(`Duplicate built block id "${blockId}".`);
      blockIds.add(blockId);
      if (
        record.kind !== "example" &&
        record.kind !== "exercise" &&
        record.kind !== "lab"
      ) {
        fail(`${blockContext} has an unsupported kind.`);
      }
      const moduleBlock: BuiltModuleBlock = {
        id: blockId,
        title: expectText(record.title, `${blockContext} title`),
        kind: record.kind,
        language: expectText(record.language, `${blockContext} language`),
        runtime: expectText(record.runtime, `${blockContext} runtime`),
        moduleId: expectId(record.moduleId, `${blockContext} module id`),
        moduleVersion: expectText(
          record.moduleVersion,
          `${blockContext} module version`,
        ),
        source: expectString(record.source, `${blockContext} source`),
        exerciseRevision: expectRevision(
          record.exerciseRevision,
          `${blockContext} exercise revision`,
        ),
        moduleOptions: expectModuleJson(
          record.moduleOptions,
          `${blockContext} module options`,
        ),
      };
      if (record.checkRevision !== undefined) {
        moduleBlock.checkRevision = expectRevision(
          record.checkRevision,
          `${blockContext} Check revision`,
        );
      }
      if (record.guidance !== undefined) {
        if (record.kind !== "exercise") {
          fail(
            `${blockContext} guidance is only supported on exercise blocks.`,
          );
        }
        moduleBlock.guidance = validateBuiltGuidance(
          record.guidance,
          `${blockContext} guidance`,
        );
      }
      return moduleBlock;
    });
    return { id, title, blocks };
  });

  const course: BuiltCourse = {
    formatVersion,
    frameworkApiVersion: 1,
    id: expectId(value.id, "Built course id"),
    revision: expectRevision(value.revision, "Built course revision"),
    title: expectText(value.title, "Built course title"),
    chapters,
  };
  for (const chapter of course.chapters) {
    for (const [index, block] of chapter.blocks.entries()) {
      if (block.kind !== "prediction" || block.activity === undefined) continue;
      const activityIndex = chapter.blocks.findIndex(
        (candidate) => candidate.id === block.activity,
      );
      const activity = chapter.blocks[activityIndex];
      if (
        activityIndex <= index ||
        !activity ||
        activity.kind === "prose" ||
        activity.kind === "prediction" ||
        activity.kind === "checkpoint"
      ) {
        fail(
          `Built prediction block "${block.id}" activity must name a later module block in the same chapter.`,
        );
      }
    }
  }
  return course;
}

function validateBuiltGuidance(
  value: unknown,
  context: string,
): BuiltExerciseGuidance {
  expectObject(value, context, ["revision", "hints", "solution"]);
  const revision = expectRevision(value.revision, `${context} revision`);
  expectArray(value.hints, `${context} hints`);
  const hintIds = new Set<string>();
  const hints = value.hints.map((hint, index): BuiltGuidanceHint => {
    const hintContext = `${context} hint ${index + 1}`;
    expectObject(hint, hintContext, ["id", "title", "html"]);
    const id = expectId(hint.id, `${hintContext} id`);
    if (hintIds.has(id)) fail(`${context} has duplicate hint id "${id}".`);
    hintIds.add(id);
    return {
      id,
      title: expectText(hint.title, `${hintContext} title`),
      html: expectString(hint.html, `${hintContext} html`),
    };
  });
  expectObject(value.solution, `${context} solution`, [
    "source",
    "explanationHtml",
  ]);
  return {
    revision,
    hints,
    solution: {
      source: expectString(value.solution.source, `${context} solution source`),
      explanationHtml: expectString(
        value.solution.explanationHtml,
        `${context} solution explanation html`,
      ),
    },
  };
}

function expectString(value: unknown, context: string): string {
  if (typeof value !== "string") fail(`${context} must be text.`);
  return value;
}

function expectModuleJson(value: unknown, context: string): ModuleJsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(`${context} contains an invalid number.`);
    return value;
  }
  if (Array.isArray(value))
    return value.map((item) => expectModuleJson(item, context));
  if (!value || typeof value !== "object") {
    fail(`${context} must contain JSON-compatible values.`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    fail(`${context} must contain plain objects.`);
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      expectModuleJson(item, context),
    ]),
  );
}
