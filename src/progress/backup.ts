import { isValidDraftState } from "./draftState.ts";
import type {
  DraftAlternative,
  DraftState,
  DraftVerification,
  JsonValue,
} from "./draftState.ts";

export type { JsonValue } from "./draftState.ts";
export type BackupAlternative = DraftAlternative;
export type BackupVerification = DraftVerification;

export interface BackupDraft extends DraftState {
  blockId: string;
  courseRevision: number;
}

export interface ProgressBackupV1 {
  schemaVersion: 1;
  courseId: string;
  courseRevision: number;
  drafts: BackupDraft[];
}

export interface BackupGuidanceReveal {
  blockId: string;
  guidanceRevision: number;
  hintIds: string[];
  solutionViewed: boolean;
}

export interface ProgressBackupV2 {
  schemaVersion: 2;
  courseId: string;
  courseRevision: number;
  drafts: BackupDraft[];
  reveals: BackupGuidanceReveal[];
}

export type ProgressBackup = ProgressBackupV1 | ProgressBackupV2;

export type BackupRejectionReason =
  | "malformed"
  | "newer-schema"
  | "wrong-course"
  | "wrong-revision"
  | "oversized";

export type ParseBackupResult =
  | { status: "valid"; backup: ProgressBackup }
  | { status: "rejected"; reason: BackupRejectionReason };

const BACKUP_SCHEMA_VERSION = 2;
export const MAX_BACKUP_BYTES = 8 * 1024 * 1024;
const MAX_JSON_DEPTH = 64;
const MAX_JSON_NODES = 100_000;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

interface ValidationBudget {
  jsonNodes: number;
  textBytes: number;
  activeContainers: WeakSet<object>;
}

function invalid(message: string): never {
  throw new TypeError(message);
}

function createBudget(): ValidationBudget {
  return { jsonNodes: 0, textBytes: 0, activeContainers: new WeakSet() };
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isNonnegativeInteger(value) && value > 0;
}

function isStableId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value)
  );
}

function utf8ByteLength(
  text: string,
  stopAfter = Number.POSITIVE_INFINITY,
): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < text.length &&
      text.charCodeAt(index + 1) >= 0xdc00 &&
      text.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
    if (bytes > stopAfter) return bytes;
  }
  return bytes;
}

function exceedsBackupLimit(text: string): boolean {
  if (text.length > MAX_BACKUP_BYTES) return true;
  return utf8ByteLength(text, MAX_BACKUP_BYTES) > MAX_BACKUP_BYTES;
}

function rememberText(value: string, budget: ValidationBudget): void {
  if (value.length > MAX_BACKUP_BYTES) {
    invalid("Backup contains a value that exceeds the size limit.");
  }
  budget.textBytes += utf8ByteLength(value, MAX_BACKUP_BYTES);
  if (budget.textBytes > MAX_BACKUP_BYTES) {
    invalid("Backup text exceeds the 8 MiB size limit.");
  }
}

function countNode(budget: ValidationBudget, depth: number): void {
  if (depth > MAX_JSON_DEPTH || ++budget.jsonNodes > MAX_JSON_NODES) {
    invalid("Backup JSON exceeds its structural limits.");
  }
}

function recordEntries(
  value: unknown,
  description: string,
): Map<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid(`Invalid ${description}.`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    invalid(`Invalid ${description} prototype.`);
  }

  const entries = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || DANGEROUS_KEYS.has(key)) {
      invalid(`Unsafe property in ${description}.`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      !descriptor ||
      !descriptor.enumerable ||
      !Object.prototype.hasOwnProperty.call(descriptor, "value")
    ) {
      invalid(`Invalid property in ${description}.`);
    }
    entries.set(key, descriptor.value);
  }
  return entries;
}

function requireKeys(
  entries: Map<string, unknown>,
  required: readonly string[],
  allowed: readonly string[],
  description: string,
): void {
  const allowedKeys = new Set(allowed);
  for (const key of required) {
    if (!entries.has(key)) invalid(`Missing ${key} in ${description}.`);
  }
  for (const key of entries.keys()) {
    if (!allowedKeys.has(key)) invalid(`Unexpected ${key} in ${description}.`);
  }
}

function arrayItems(value: unknown, description: string): unknown[] {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype
  ) {
    invalid(`Invalid ${description}.`);
  }
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== value.length + 1 ||
    keys.some((key) => typeof key !== "string")
  ) {
    invalid(`Invalid ${description} entries.`);
  }

  const items: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (
      !descriptor ||
      !descriptor.enumerable ||
      !Object.prototype.hasOwnProperty.call(descriptor, "value")
    ) {
      invalid(`Invalid ${description} item.`);
    }
    items.push(descriptor.value);
  }
  return items;
}

function cloneJsonValue(
  value: unknown,
  budget: ValidationBudget,
  depth: number,
  description: string,
): JsonValue {
  countNode(budget, depth);
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    rememberText(value, budget);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) invalid(`Invalid ${description} number.`);
    return value;
  }
  if (typeof value !== "object") invalid(`Invalid ${description} value.`);
  if (budget.activeContainers.has(value)) {
    invalid(`Circular ${description} value.`);
  }

  budget.activeContainers.add(value);
  try {
    if (Array.isArray(value)) {
      const items = arrayItems(value, description);
      return items.map((item) =>
        cloneJsonValue(item, budget, depth + 1, description),
      );
    }

    const entries = recordEntries(value, description);
    const clone: { [key: string]: JsonValue } = {};
    for (const [key, child] of entries) {
      rememberText(key, budget);
      Object.defineProperty(clone, key, {
        value: cloneJsonValue(child, budget, depth + 1, description),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return clone;
  } finally {
    budget.activeContainers.delete(value);
  }
}

function normalizeBackupVerification(
  value: unknown,
  source: string,
  exerciseRevision: number,
  budget: ValidationBudget,
): BackupVerification {
  const fields = recordEntries(value, "verification evidence");
  const verificationKeys = [
    "passed",
    "source",
    "exerciseRevision",
    "checkRevision",
    "executionKey",
    "evidence",
  ];
  requireKeys(
    fields,
    verificationKeys,
    verificationKeys,
    "verification evidence",
  );
  const verificationSource = fields.get("source");
  const verificationExerciseRevision = fields.get("exerciseRevision");
  const checkRevision = fields.get("checkRevision");
  const executionKey = fields.get("executionKey");
  const evidenceValue = fields.get("evidence");
  if (
    fields.get("passed") !== true ||
    verificationSource !== source ||
    verificationExerciseRevision !== exerciseRevision ||
    !isNonnegativeInteger(verificationExerciseRevision) ||
    !isNonnegativeInteger(checkRevision) ||
    typeof executionKey !== "string" ||
    executionKey.length === 0 ||
    evidenceValue === null ||
    evidenceValue === undefined ||
    (typeof evidenceValue === "string" && evidenceValue.trim().length === 0)
  ) {
    invalid("Invalid verification evidence or source binding.");
  }
  rememberText(verificationSource as string, budget);
  rememberText(executionKey, budget);
  return {
    passed: true,
    source: verificationSource as string,
    exerciseRevision: verificationExerciseRevision as number,
    checkRevision,
    executionKey,
    evidence: cloneJsonValue(
      evidenceValue,
      budget,
      0,
      "verification evidence",
    ),
  };
}

function normalizeBackupReveals(
  value: unknown,
  budget: ValidationBudget,
): BackupGuidanceReveal[] {
  const rawReveals = arrayItems(value, "guidance reveal list");
  if (rawReveals.length > MAX_JSON_NODES) {
    invalid("Backup contains too many guidance reveals.");
  }
  const identities = new Set<string>();
  const reveals: BackupGuidanceReveal[] = [];
  for (const rawReveal of rawReveals) {
    countNode(budget, 1);
    const fields = recordEntries(rawReveal, "guidance reveal");
    const keys = ["blockId", "guidanceRevision", "hintIds", "solutionViewed"];
    requireKeys(fields, keys, keys, "guidance reveal");
    const blockId = fields.get("blockId");
    const guidanceRevision = fields.get("guidanceRevision");
    const solutionViewed = fields.get("solutionViewed");
    if (
      !isStableId(blockId) ||
      !isPositiveInteger(guidanceRevision) ||
      typeof solutionViewed !== "boolean"
    ) {
      invalid("Invalid guidance reveal identity or state.");
    }
    rememberText(blockId, budget);

    const identity = JSON.stringify([blockId, guidanceRevision]);
    if (identities.has(identity)) {
      invalid("Backup contains a duplicate guidance reveal record.");
    }
    identities.add(identity);

    const rawHintIds = arrayItems(fields.get("hintIds"), "guidance hint IDs");
    if (rawHintIds.length > MAX_JSON_NODES) {
      invalid("Guidance reveal contains too many hint IDs.");
    }
    const hintIds = new Set<string>();
    for (const rawHintId of rawHintIds) {
      countNode(budget, 2);
      if (
        !isStableId(rawHintId) ||
        hintIds.has(rawHintId)
      ) {
        invalid("Invalid or duplicate guidance hint ID.");
      }
      rememberText(rawHintId, budget);
      hintIds.add(rawHintId);
    }
    if (hintIds.size === 0 && !solutionViewed) {
      invalid("Guidance reveal record contains no viewed content.");
    }
    reveals.push({
      blockId,
      guidanceRevision,
      hintIds: [...hintIds].sort(),
      solutionViewed,
    });
  }

  return reveals.sort((left, right) =>
    left.blockId < right.blockId
      ? -1
      : left.blockId > right.blockId
        ? 1
        : left.guidanceRevision - right.guidanceRevision,
  );
}

function normalizeBackup(
  value: unknown,
  budget: ValidationBudget,
): ProgressBackup {
  const root = recordEntries(value, "backup");
  const schemaVersion = root.get("schemaVersion");
  if (schemaVersion !== 1 && schemaVersion !== 2) {
    invalid("Unsupported backup schema version.");
  }
  const baseKeys = ["schemaVersion", "courseId", "courseRevision", "drafts"];
  requireKeys(
    root,
    schemaVersion === 1 ? baseKeys : [...baseKeys, "reveals"],
    schemaVersion === 1 ? baseKeys : [...baseKeys, "reveals"],
    "backup",
  );

  const courseId = root.get("courseId");
  const courseRevision = root.get("courseRevision");
  if (typeof courseId !== "string" || courseId.length === 0) {
    invalid("Invalid backup course ID.");
  }
  rememberText(courseId, budget);
  if (!isNonnegativeInteger(courseRevision)) {
    invalid("Invalid backup course revision.");
  }

  const draftsValue = arrayItems(root.get("drafts"), "draft list");
  if (draftsValue.length > MAX_JSON_NODES) {
    invalid("Backup contains too many drafts.");
  }
  const blockIds = new Set<string>();
  const drafts: BackupDraft[] = [];
  for (const rawDraft of draftsValue) {
    countNode(budget, 1);
    const fields = recordEntries(rawDraft, "draft");
    requireKeys(
      fields,
      [
        "blockId",
        "courseRevision",
        "exerciseRevision",
        "source",
        "revision",
        "alternatives",
      ],
      [
        "blockId",
        "courseRevision",
        "exerciseRevision",
        "source",
        "revision",
        "alternatives",
        "verification",
      ],
      "draft",
    );

    const blockId = fields.get("blockId");
    const draftCourseRevision = fields.get("courseRevision");
    const exerciseRevision = fields.get("exerciseRevision");
    const source = fields.get("source");
    const revisionValue = fields.get("revision");
    if (typeof blockId !== "string" || blockId.length === 0) {
      invalid("Invalid draft block ID.");
    }
    if (blockIds.has(blockId)) invalid("Backup contains a duplicate block ID.");
    blockIds.add(blockId);
    rememberText(blockId, budget);
    if (!isNonnegativeInteger(draftCourseRevision)) {
      invalid("Invalid draft course revision.");
    }
    if (!isNonnegativeInteger(exerciseRevision)) {
      invalid("Invalid draft exercise revision.");
    }
    if (source !== null && typeof source !== "string") {
      invalid("Invalid draft source.");
    }
    if (typeof source === "string") rememberText(source, budget);
    const revision =
      source === null
        ? revisionValue === 0
          ? 0
          : invalid("Invalid conflict-only draft revision.")
        : isPositiveInteger(revisionValue)
          ? revisionValue
          : invalid("Invalid active draft revision.");

    const rawAlternatives = arrayItems(
      fields.get("alternatives"),
      "alternatives",
    );
    if (rawAlternatives.length > MAX_JSON_NODES) {
      invalid("Draft contains too many alternatives.");
    }
    const alternatives: BackupAlternative[] = rawAlternatives.map(
      (rawAlternative) => {
        countNode(budget, 2);
        const alternative = recordEntries(rawAlternative, "alternative");
        requireKeys(
          alternative,
          ["source", "courseRevision", "exerciseRevision", "expectedRevision"],
          [
            "source",
            "courseRevision",
            "exerciseRevision",
            "expectedRevision",
            "verification",
          ],
          "alternative",
        );
        const alternativeSource = alternative.get("source");
        const alternativeCourseRevision = alternative.get("courseRevision");
        const alternativeExerciseRevision = alternative.get("exerciseRevision");
        const expectedRevision = alternative.get("expectedRevision");
        if (typeof alternativeSource !== "string") {
          invalid("Invalid alternative source.");
        }
        rememberText(alternativeSource, budget);
        if (
          !isNonnegativeInteger(alternativeCourseRevision) ||
          !isNonnegativeInteger(alternativeExerciseRevision) ||
          !isNonnegativeInteger(expectedRevision)
        ) {
          invalid("Invalid alternative revision metadata.");
        }
        const verification = alternative.has("verification")
          ? normalizeBackupVerification(
              alternative.get("verification"),
              alternativeSource,
              alternativeExerciseRevision,
              budget,
            )
          : undefined;
        return {
          source: alternativeSource,
          courseRevision: alternativeCourseRevision,
          exerciseRevision: alternativeExerciseRevision,
          expectedRevision,
          ...(verification ? { verification } : {}),
        };
      },
    );

    let verification: BackupVerification | undefined;
    if (fields.has("verification")) {
      if (source === null) {
        invalid("Conflict-only draft cannot contain verification evidence.");
      }
      verification = normalizeBackupVerification(
        fields.get("verification"),
        source,
        exerciseRevision,
        budget,
      );
    }

    const draftState: DraftState = {
      exerciseRevision,
      source,
      revision,
      alternatives,
      ...(verification ? { verification } : {}),
    };
    if (!isValidDraftState(draftState)) {
      invalid("Invalid draft revision, alternatives, or verification evidence.");
    }

    drafts.push({
      blockId,
      courseRevision: draftCourseRevision,
      ...draftState,
    });
  }

  if (schemaVersion === 1) {
    return { schemaVersion, courseId, courseRevision, drafts };
  }

  const reveals = normalizeBackupReveals(root.get("reveals"), budget);
  drafts.sort((left, right) =>
    left.blockId < right.blockId ? -1 : left.blockId > right.blockId ? 1 : 0,
  );
  return { schemaVersion, courseId, courseRevision, drafts, reveals };
}

export function serializeBackup(value: unknown): string {
  const backup = normalizeBackup(value, createBudget());
  const serialized = JSON.stringify(backup);
  if (exceedsBackupLimit(serialized)) {
    throw new RangeError("Backup exceeds the 8 MiB size limit.");
  }
  return serialized;
}

export function parseBackup(
  raw: string,
  expectedCourseId: string,
  expectedCourseRevision: number,
): ParseBackupResult {
  if (typeof raw !== "string")
    return { status: "rejected", reason: "malformed" };
  if (exceedsBackupLimit(raw))
    return { status: "rejected", reason: "oversized" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "rejected", reason: "malformed" };
  }

  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const version = Object.getOwnPropertyDescriptor(
      parsed,
      "schemaVersion",
    )?.value;
    if (isPositiveInteger(version) && version > BACKUP_SCHEMA_VERSION) {
      return { status: "rejected", reason: "newer-schema" };
    }
  }

  let backup: ProgressBackup;
  try {
    backup = normalizeBackup(parsed, createBudget());
  } catch {
    return { status: "rejected", reason: "malformed" };
  }

  if (
    typeof expectedCourseId !== "string" ||
    expectedCourseId.length === 0 ||
    !isNonnegativeInteger(expectedCourseRevision)
  ) {
    return { status: "rejected", reason: "malformed" };
  }
  if (backup.courseId !== expectedCourseId) {
    return { status: "rejected", reason: "wrong-course" };
  }
  if (backup.courseRevision !== expectedCourseRevision) {
    return { status: "rejected", reason: "wrong-revision" };
  }
  return { status: "valid", backup };
}
