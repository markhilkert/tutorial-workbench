import {
  FRAMEWORK_MODULE_API_VERSION,
  type AuthoringModule,
  type AuthoredModuleBlock,
  type ModuleJsonValue,
} from "./modules.ts";
import {
  validateManifest,
  type BuiltCheckpointBlock,
  type BuiltCourse,
  type BuiltExerciseGuidance,
  type BuiltModuleBlock,
  type ManifestExerciseGuidance,
  type ManifestBlock,
  type CheckpointManifestBlock,
  type ModuleManifestBlock,
  type PredictionManifestBlock,
} from "./manifest.ts";
import {
  isSafeCheckpointFilename,
  MAX_CHECKPOINT_BYTES,
} from "./checkpoint.ts";
import { renderGuidanceMarkdown } from "./markdown.mjs";

export type CourseFileReader = (
  reference: string,
  context: string,
) => Promise<string>;

export type CourseBinaryFileReader = (
  reference: string,
  context: string,
  maxBytes: number,
) => Promise<Uint8Array>;

type CheckpointFileReader = (
  reference: string,
  context: string,
) => Promise<Uint8Array>;

export type ProseRenderer = (source: string) => string;

export async function createBuiltCourse(
  value: unknown,
  modules: readonly AuthoringModule[],
  readFile: CourseFileReader,
  renderProse: ProseRenderer,
  readBinaryFile?: CourseBinaryFileReader,
): Promise<BuiltCourse> {
  const manifest = validateManifest(value);
  const registry = validateRegistry(modules);
  let checkpointBytes = 0;
  let checkpointReadQueue = Promise.resolve();
  const readCheckpointFile: CheckpointFileReader = (reference, context) => {
    const reading = checkpointReadQueue.then(async () => {
      if (!readBinaryFile) {
        throw new Error(
          `${context} requires an explicit binary file reader for checkpoint files.`,
        );
      }
      const remainingBytes = MAX_CHECKPOINT_BYTES - checkpointBytes;
      const content = await readBinaryFile(reference, context, remainingBytes);
      if (!(content instanceof Uint8Array)) {
        throw new Error(`${context} binary file reader must return bytes.`);
      }
      if (content.byteLength > remainingBytes) {
        throw new Error(
          `${context} checkpoint payloads exceed the 16 MiB size limit.`,
        );
      }
      checkpointBytes += content.byteLength;
      return content;
    });
    checkpointReadQueue = reading.then(
      () => undefined,
      () => undefined,
    );
    return reading;
  };
  const chapters = await Promise.all(
    manifest.chapters.map(async (chapter) => ({
      id: chapter.id,
      title: chapter.title,
      blocks: await Promise.all(
        chapter.blocks.map(async (block) =>
          buildBlock(
            block,
            manifest.revision,
            registry,
            readFile,
            readCheckpointFile,
            renderProse,
          ),
        ),
      ),
    })),
  );

  return {
    formatVersion: manifest.formatVersion,
    frameworkApiVersion: FRAMEWORK_MODULE_API_VERSION,
    id: manifest.id,
    revision: manifest.revision,
    title: manifest.title,
    chapters,
  };
}

export function validateRegistry(
  modules: readonly AuthoringModule[],
): Map<string, { module: AuthoringModule; supportsCheck: boolean }> {
  const moduleIds = new Set<string>();
  const runtimes = new Map<
    string,
    { module: AuthoringModule; supportsCheck: boolean }
  >();

  for (const module of modules) {
    if (
      !isRecord(module) ||
      !isNonemptyText(module.id) ||
      !isNonemptyText(module.version)
    ) {
      throw new Error("The authoring registry contains an invalid module.");
    }
    if (moduleIds.has(module.id)) {
      throw new Error(`Duplicate authoring module id "${module.id}".`);
    }
    moduleIds.add(module.id);
    if (module.frameworkApiVersion !== FRAMEWORK_MODULE_API_VERSION) {
      throw new Error(
        `Module "${module.id}" supports framework API ${module.frameworkApiVersion}; this build requires ${FRAMEWORK_MODULE_API_VERSION}.`,
      );
    }
    if (!(module.browserEntry instanceof URL)) {
      throw new Error(`Module "${module.id}" has no browser entry point.`);
    }
    if (typeof module.prepareBlock !== "function") {
      throw new Error(`Module "${module.id}" has no block preparation hook.`);
    }
    if (!Array.isArray(module.runtimes) || module.runtimes.length === 0) {
      throw new Error(
        `Module "${module.id}" must declare a supported runtime.`,
      );
    }

    for (const runtime of module.runtimes) {
      if (
        !isRecord(runtime) ||
        !isNonemptyText(runtime.language) ||
        !isNonemptyText(runtime.runtime) ||
        typeof runtime.supportsCheck !== "boolean"
      ) {
        throw new Error(`Module "${module.id}" declares an invalid runtime.`);
      }
      const key = runtimeKey(runtime.language, runtime.runtime);
      if (runtimes.has(key)) {
        throw new Error(
          `Multiple authoring modules support ${runtime.language}/${runtime.runtime}.`,
        );
      }
      runtimes.set(key, { module, supportsCheck: runtime.supportsCheck });
    }
  }
  return runtimes;
}

function runtimeKey(language: string, runtime: string): string {
  return `${language}\u0000${runtime}`;
}

function modulePreparationError(error: unknown, context: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  const hasBlockContext =
    message === context ||
    message.startsWith(`${context} `) ||
    message.startsWith(`${context}:`);
  if (hasBlockContext) {
    return error instanceof Error
      ? error
      : new Error(message, { cause: error });
  }
  return new Error(
    `${context} ${message || "module preparation hook failed."}`,
    { cause: error },
  );
}

async function buildBlock(
  block: ManifestBlock,
  courseRevision: number,
  registry: Map<string, { module: AuthoringModule; supportsCheck: boolean }>,
  readFile: CourseFileReader,
  readCheckpointFile: CheckpointFileReader,
  renderProse: ProseRenderer,
) {
  if (block.kind === "prose") {
    const source = await readFile(block.file, `Block "${block.id}"`);
    return { id: block.id, kind: "prose" as const, html: renderProse(source) };
  }

  if (block.kind === "checkpoint") {
    return buildCheckpointBlock(
      block,
      readFile,
      readCheckpointFile,
      renderProse,
    );
  }

  if (block.kind === "prediction") {
    return buildPredictionBlock(block, readFile, renderProse);
  }

  const context = `Block "${block.id}"`;
  const selected = registry.get(runtimeKey(block.language, block.runtime));
  if (!selected) {
    throw new Error(
      `${context} uses unknown runtime "${block.runtime}" for language "${block.language}". Register a trusted module that supports this combination.`,
    );
  }
  if (block.checkRevision !== undefined) {
    if (!selected.supportsCheck) {
      throw new Error(
        `${context} declares checkRevision but its selected runtime has no Check capability.`,
      );
    }
    if (block.exerciseRevision === undefined) {
      throw new Error(
        `${context} declares checkRevision without an exerciseRevision.`,
      );
    }
  }

  const source = await readFile(block.source, context);
  const guidance = block.guidance
    ? await buildGuidance(block.guidance, context, readFile)
    : undefined;
  const authoredBlock: AuthoredModuleBlock = {
    id: block.id,
    title: block.title,
    kind: block.kind,
    language: block.language,
    runtime: block.runtime,
    sourceReference: block.source,
    source,
    runtimeOptions: block.runtimeOptions,
    ...(block.exerciseRevision !== undefined
      ? { exerciseRevision: block.exerciseRevision }
      : {}),
    ...(block.checkRevision !== undefined
      ? { checkRevision: block.checkRevision }
      : {}),
  };
  let moduleOptions: ModuleJsonValue;
  try {
    moduleOptions = await selected.module.prepareBlock(authoredBlock, {
      readFile: (reference) => readFile(reference, context),
    });
  } catch (error) {
    throw modulePreparationError(error, context);
  }
  if (!isJsonValue(moduleOptions)) {
    throw new Error(`${context} module options are not JSON-compatible.`);
  }
  return {
    id: block.id,
    title: block.title,
    kind: block.kind,
    language: block.language,
    runtime: block.runtime,
    moduleId: selected.module.id,
    moduleVersion: selected.module.version,
    source,
    exerciseRevision: block.exerciseRevision ?? courseRevision,
    ...(block.checkRevision !== undefined
      ? { checkRevision: block.checkRevision }
      : {}),
    moduleOptions,
    ...(guidance ? { guidance } : {}),
  } satisfies BuiltModuleBlock;
}

async function buildPredictionBlock(
  block: PredictionManifestBlock,
  readFile: CourseFileReader,
  renderProse: ProseRenderer,
) {
  const prompt = await readFile(block.prompt, `Block "${block.id}" prompt`);
  return {
    id: block.id,
    kind: "prediction" as const,
    title: block.title,
    promptHtml: renderProse(prompt),
    ...(block.activity ? { activity: block.activity } : {}),
  };
}

async function buildCheckpointBlock(
  block: CheckpointManifestBlock,
  readFile: CourseFileReader,
  readCheckpointFile: CheckpointFileReader,
  renderProse: ProseRenderer,
): Promise<BuiltCheckpointBlock> {
  const context = `Block "${block.id}"`;
  const filename = block.file.split("/").at(-1) ?? "";
  if (!isSafeCheckpointFilename(filename)) {
    throw new Error(
      `${context} filename "${filename}" must be a safe portable filename.`,
    );
  }
  const [instructions, content] = await Promise.all([
    readFile(block.instructions, `${context} instructions`),
    readCheckpointFile(block.file, context),
  ]);
  return {
    id: block.id,
    kind: "checkpoint",
    title: block.title,
    instructionsHtml: renderProse(instructions),
    filename,
    size: content.byteLength,
    contentBase64: encodeBase64(content),
  };
}

function encodeBase64(content: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < content.byteLength; offset += chunkSize) {
    binary += String.fromCharCode(
      ...content.subarray(offset, offset + chunkSize),
    );
  }
  return btoa(binary);
}

async function buildGuidance(
  guidance: ManifestExerciseGuidance,
  context: string,
  readFile: CourseFileReader,
): Promise<BuiltExerciseGuidance> {
  const hints = await Promise.all(
    guidance.hints.map(async (hint) => ({
      id: hint.id,
      title: hint.title,
      html: renderGuidanceMarkdown(
        await readFile(hint.file, `${context} hint "${hint.id}"`),
      ),
    })),
  );
  const [source, explanation] = await Promise.all([
    readFile(guidance.solution.source, `${context} solution source`),
    readFile(guidance.solution.explanation, `${context} solution explanation`),
  ]);
  return {
    revision: guidance.revision,
    hints,
    solution: {
      source,
      explanationHtml: renderGuidanceMarkdown(explanation),
    },
  };
}

function isJsonValue(
  value: unknown,
): value is BuiltModuleBlock["moduleOptions"] {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Object.keys(value).every((key) => isJsonValue(value[key]))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonemptyText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
