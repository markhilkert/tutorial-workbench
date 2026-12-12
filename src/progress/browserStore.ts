import {
  parseBackup,
  serializeBackup,
  type BackupDraft,
  type BackupGuidanceReveal,
  type BackupRejectionReason,
  type ProgressBackup,
} from "./backup.ts";
import { isValidDraftState } from "./draftState.ts";
import type {
  DraftAlternative as SharedDraftAlternative,
  DraftVerification,
  JsonValue,
} from "./draftState.ts";

export interface BrowserStore {
  loadDraft(courseId: string, blockId: string): Promise<StoredDraft | null>;
  loadGuidanceReveal(
    identity: GuidanceRevealIdentity,
  ): Promise<StoredGuidanceReveal | null>;
  revealGuidance(reveal: RevealGuidanceInput): Promise<StoredGuidanceReveal>;
  saveDraft(draft: SaveDraftInput): Promise<SaveDraftResult>;
  stageDraftAlternative(draft: StageDraftAlternativeInput): Promise<void>;
  resolveDraft(draft: ResolveDraftInput): Promise<ResolveDraftResult>;
  exportCourseBackup(courseId: string, courseRevision: number): Promise<string>;
  previewCourseImport(
    raw: string,
    options: CourseImportOptions,
  ): Promise<CourseImportPreview>;
  applyCourseImport(
    preview: CourseImportPreview,
  ): Promise<ApplyCourseImportResult>;
  close(): void;
}

export interface BrowserStoreOptions {
  databaseName: string;
  onVersionChange?: (newVersion: number | null) => void;
}

export type DraftAlternative = SharedDraftAlternative;

export interface StoredDraft {
  formatVersion: 1;
  courseId: string;
  courseRevision: number;
  blockId: string;
  exerciseRevision: number;
  source: string | null;
  revision: number;
  alternatives: DraftAlternative[];
  verification?: DraftVerification;
}

export interface GuidanceRevealIdentity {
  courseId: string;
  blockId: string;
  guidanceRevision: number;
}

export interface StoredGuidanceReveal extends GuidanceRevealIdentity {
  formatVersion: 1;
  hintIds: string[];
  solutionViewed: boolean;
}

export interface RevealGuidanceInput extends GuidanceRevealIdentity {
  hintId?: string;
  solutionViewed?: true;
}

export interface SaveDraftInput {
  courseId: string;
  courseRevision: number;
  blockId: string;
  exerciseRevision: number;
  source: string;
  expectedRevision: number;
  verification?: DraftVerification | null;
}

export type StageDraftAlternativeInput = Omit<
  SaveDraftInput,
  "expectedRevision"
> & { baseRevision: number };

export interface ResolveDraftInput {
  courseId: string;
  blockId: string;
  expectedRevision: number;
  alternativeIndex: number;
}

export type SaveDraftResult =
  | { status: "saved"; revision: number }
  | { status: "conflict"; currentRevision: number };

export type ResolveDraftInvalidReason =
  | "invalid-input"
  | "invalid-record-key"
  | "invalid-revision"
  | "invalid-alternative-index"
  | "malformed-record"
  | "alternative-index-out-of-range";

export type ResolveDraftResult =
  SaveDraftResult | { status: "invalid"; reason: ResolveDraftInvalidReason };

export interface CourseImportOptions {
  courseId: string;
  courseRevision: number;
  knownBlockIds: readonly string[];
}

export interface ReadyCourseImportPreview {
  status: "ready";
  existingIds: readonly string[];
  additions: readonly string[];
  unknownIds: readonly string[];
  incoming: readonly CourseImportRecordSummary[];
  incomingGuidance: readonly CourseImportGuidanceSummary[];
}

export interface CourseImportRecordSummary {
  blockId: string;
  hasPrimarySource: boolean;
  alternativeCount: number;
}

export interface CourseImportGuidanceSummary
  extends Omit<BackupGuidanceReveal, "hintIds"> {
  hintIds: readonly string[];
  unknownToCourse: boolean;
}

export type CourseImportPreview =
  | ReadyCourseImportPreview
  | { status: "rejected"; reason: BackupRejectionReason };

export type ApplyCourseImportResult =
  | { status: "applied" }
  | { status: "stale-preview" }
  | { status: "invalid-preview" };

interface StoredImportPreview {
  backup: ProgressBackup;
  records: Map<string, StoredDraft | null>;
}

const DATABASE_VERSION = 2;
const BLOCKED_OPEN_TIMEOUT_MS = 2_000;
const DRAFT_FORMAT_VERSION = 1;
const GUIDANCE_FORMAT_VERSION = 1;
const RECORDS_STORE = "records";
const GUIDANCE_STORE = "guidance";
const MAX_STORE_JSON_DEPTH = 64;
const MAX_STORE_JSON_NODES = 100_000;
const DANGEROUS_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function draftKey(courseId: string, blockId: string): IDBValidKey {
  return [courseId, blockId];
}

function guidanceKey(
  courseId: string,
  blockId: string,
  guidanceRevision: number,
): IDBValidKey {
  return [courseId, blockId, guidanceRevision];
}

function sameAlternative(
  left: DraftAlternative,
  right: DraftAlternative,
): boolean {
  return (
    left.source === right.source &&
    left.courseRevision === right.courseRevision &&
    left.exerciseRevision === right.exerciseRevision &&
    left.expectedRevision === right.expectedRevision &&
    sameVerification(left.verification, right.verification)
  );
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sameVerification(
  left: DraftVerification | undefined,
  right: DraftVerification | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.passed === right.passed &&
    left.source === right.source &&
    left.exerciseRevision === right.exerciseRevision &&
    left.checkRevision === right.checkRevision &&
    left.executionKey === right.executionKey &&
    canonicalJson(left.evidence) === canonicalJson(right.evidence)
  );
}

function validNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validPositiveInteger(value: unknown): value is number {
  return validNonnegativeInteger(value) && value > 0;
}

function validStableId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value)
  );
}

function recordEntries(value: unknown, description: string): Map<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`Invalid ${description}.`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`Invalid ${description} prototype.`);
  }

  const entries = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || DANGEROUS_JSON_KEYS.has(key)) {
      throw new TypeError(`Unsafe property in ${description}.`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      !descriptor ||
      !descriptor.enumerable ||
      !Object.prototype.hasOwnProperty.call(descriptor, "value")
    ) {
      throw new TypeError(`Invalid property in ${description}.`);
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
  if (required.some((key) => !entries.has(key))) {
    throw new TypeError(`Invalid ${description}.`);
  }
  if ([...entries.keys()].some((key) => !allowedKeys.has(key))) {
    throw new TypeError(`Unexpected property in ${description}.`);
  }
}

function validGuidanceRevealInput(value: unknown): value is RevealGuidanceInput {
  try {
    const fields = recordEntries(value, "guidance reveal input");
    const identityKeys = ["courseId", "blockId", "guidanceRevision"];
    requireKeys(
      fields,
      identityKeys,
      [...identityKeys, "hintId", "solutionViewed"],
      "guidance reveal input",
    );
    const hasHint = fields.has("hintId");
    const hasSolution = fields.has("solutionViewed");
    return (
      typeof fields.get("courseId") === "string" &&
      fields.get("courseId") !== "" &&
      validStableId(fields.get("blockId")) &&
      validPositiveInteger(fields.get("guidanceRevision")) &&
      hasHint !== hasSolution &&
      (hasHint
        ? validStableId(fields.get("hintId"))
        : fields.get("solutionViewed") === true)
    );
  } catch {
    return false;
  }
}

function validGuidanceRevealIdentity(
  value: unknown,
): value is GuidanceRevealIdentity {
  try {
    const fields = recordEntries(value, "guidance reveal identity");
    const keys = ["courseId", "blockId", "guidanceRevision"];
    requireKeys(fields, keys, keys, "guidance reveal identity");
    return (
      typeof fields.get("courseId") === "string" &&
      fields.get("courseId") !== "" &&
      validStableId(fields.get("blockId")) &&
      validPositiveInteger(fields.get("guidanceRevision"))
    );
  } catch {
    return false;
  }
}

function normalizeStoredGuidanceReveal(
  value: unknown,
  identity?: GuidanceRevealIdentity,
): StoredGuidanceReveal {
  const fields = recordEntries(value, "browser guidance reveal");
  const keys = [
    "formatVersion",
    "courseId",
    "blockId",
    "guidanceRevision",
    "hintIds",
    "solutionViewed",
  ];
  requireKeys(fields, keys, keys, "browser guidance reveal");
  const courseId = fields.get("courseId");
  const blockId = fields.get("blockId");
  const guidanceRevision = fields.get("guidanceRevision");
  const rawHintIds = fields.get("hintIds");
  if (
    fields.get("formatVersion") !== GUIDANCE_FORMAT_VERSION ||
    typeof courseId !== "string" ||
    courseId.length === 0 ||
    !validStableId(blockId) ||
    !validPositiveInteger(guidanceRevision) ||
    !Array.isArray(rawHintIds) ||
    Object.getPrototypeOf(rawHintIds) !== Array.prototype ||
    rawHintIds.length > MAX_STORE_JSON_NODES ||
    typeof fields.get("solutionViewed") !== "boolean"
  ) {
    throw new TypeError("Invalid browser guidance reveal.");
  }
  const arrayKeys = Reflect.ownKeys(rawHintIds);
  if (
    arrayKeys.length !== rawHintIds.length + 1 ||
    arrayKeys.some((key) => typeof key !== "string")
  ) {
    throw new TypeError("Invalid browser guidance hint IDs.");
  }
  const hintIds: string[] = [];
  const uniqueHintIds = new Set<string>();
  for (let index = 0; index < rawHintIds.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(rawHintIds, String(index));
    if (
      !descriptor ||
      !descriptor.enumerable ||
      !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
      !validStableId(descriptor.value) ||
      uniqueHintIds.has(descriptor.value)
    ) {
      throw new TypeError("Invalid browser guidance hint IDs.");
    }
    hintIds.push(descriptor.value);
    uniqueHintIds.add(descriptor.value);
  }
  if (
    identity &&
    (courseId !== identity.courseId ||
      blockId !== identity.blockId ||
      guidanceRevision !== identity.guidanceRevision)
  ) {
    throw new TypeError("Browser guidance key does not match its record.");
  }
  return {
    formatVersion: GUIDANCE_FORMAT_VERSION,
    courseId,
    blockId,
    guidanceRevision,
    hintIds: hintIds.sort(),
    solutionViewed: fields.get("solutionViewed") as boolean,
  };
}

interface JsonCloneBudget {
  nodes: number;
  activeContainers: WeakSet<object>;
}

function cloneStoreJsonValue(
  value: unknown,
  budget: JsonCloneBudget,
  depth: number,
): JsonValue {
  if (++budget.nodes > MAX_STORE_JSON_NODES || depth > MAX_STORE_JSON_DEPTH) {
    throw new TypeError("Verification evidence exceeds storage limits.");
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Verification evidence contains an invalid number.");
    }
    return value;
  }
  if (typeof value !== "object") {
    throw new TypeError("Verification evidence must contain JSON values.");
  }
  if (budget.activeContainers.has(value)) {
    throw new TypeError("Verification evidence cannot be circular.");
  }

  budget.activeContainers.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) {
        throw new TypeError("Verification evidence has an invalid array.");
      }
      const keys = Reflect.ownKeys(value);
      if (
        keys.length !== value.length + 1 ||
        keys.some((key) => typeof key !== "string")
      ) {
        throw new TypeError("Verification evidence has invalid array entries.");
      }
      const items: JsonValue[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (
          !descriptor ||
          !descriptor.enumerable ||
          !Object.prototype.hasOwnProperty.call(descriptor, "value")
        ) {
          throw new TypeError("Verification evidence has an invalid array item.");
        }
        items.push(cloneStoreJsonValue(descriptor.value, budget, depth + 1));
      }
      return items;
    }

    const entries = recordEntries(value, "verification evidence");
    const clone: { [key: string]: JsonValue } = {};
    for (const [key, child] of entries) {
      Object.defineProperty(clone, key, {
        value: cloneStoreJsonValue(child, budget, depth + 1),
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

function cloneVerification(
  value: unknown,
  source: string,
  exerciseRevision: number,
): DraftVerification {
  const entries = recordEntries(value, "verification evidence");
  const fields = [
    "passed",
    "source",
    "exerciseRevision",
    "checkRevision",
    "executionKey",
    "evidence",
  ];
  requireKeys(entries, fields, fields, "verification evidence");
  const verificationSource = entries.get("source");
  const verificationExerciseRevision = entries.get("exerciseRevision");
  const checkRevision = entries.get("checkRevision");
  const executionKey = entries.get("executionKey");
  const evidence = entries.get("evidence");
  if (
    entries.get("passed") !== true ||
    verificationSource !== source ||
    verificationExerciseRevision !== exerciseRevision ||
    !validNonnegativeInteger(verificationExerciseRevision) ||
    !validNonnegativeInteger(checkRevision) ||
    typeof executionKey !== "string" ||
    executionKey.length === 0 ||
    evidence === null ||
    evidence === undefined ||
    (typeof evidence === "string" && evidence.trim().length === 0)
  ) {
    throw new TypeError("Invalid verification evidence or source binding.");
  }

  return {
    passed: true,
    source,
    exerciseRevision,
    checkRevision,
    executionKey,
    evidence: cloneStoreJsonValue(evidence, {
      nodes: 0,
      activeContainers: new WeakSet(),
    }, 0),
  };
}

function normalizeStoredAlternatives(value: unknown): DraftAlternative[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw new TypeError("Invalid browser draft alternatives.");
  }
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== value.length + 1 ||
    keys.some((key) => typeof key !== "string")
  ) {
    throw new TypeError("Invalid browser draft alternatives.");
  }
  const alternatives: DraftAlternative[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (
      !descriptor ||
      !descriptor.enumerable ||
      !Object.prototype.hasOwnProperty.call(descriptor, "value")
    ) {
      throw new TypeError("Invalid browser draft alternative.");
    }
    const fields = recordEntries(descriptor.value, "browser draft alternative");
    const required = [
      "source",
      "courseRevision",
      "exerciseRevision",
      "expectedRevision",
    ];
    requireKeys(
      fields,
      required,
      [...required, "verification"],
      "browser draft alternative",
    );
    const source = fields.get("source");
    const courseRevision = fields.get("courseRevision");
    const exerciseRevision = fields.get("exerciseRevision");
    const expectedRevision = fields.get("expectedRevision");
    if (
      typeof source !== "string" ||
      !validNonnegativeInteger(courseRevision) ||
      !validNonnegativeInteger(exerciseRevision) ||
      !validNonnegativeInteger(expectedRevision)
    ) {
      throw new TypeError("Invalid browser draft alternative.");
    }
    const verification = fields.has("verification")
      ? cloneVerification(fields.get("verification"), source, exerciseRevision)
      : undefined;
    alternatives.push({
      source,
      courseRevision,
      exerciseRevision,
      expectedRevision,
      ...(verification ? { verification } : {}),
    });
  }
  return alternatives;
}

function normalizeStoredDraft(value: unknown): StoredDraft {
  const record = recordEntries(value, "browser draft record");
  const required = [
    "formatVersion",
    "courseId",
    "courseRevision",
    "blockId",
    "exerciseRevision",
    "source",
    "revision",
    "alternatives",
  ];
  requireKeys(record, required, [...required, "verification"], "browser draft record");
  const courseId = record.get("courseId");
  const courseRevision = record.get("courseRevision");
  const blockId = record.get("blockId");
  const exerciseRevision = record.get("exerciseRevision");
  const source = record.get("source");
  const revision = record.get("revision");
  if (
    record.get("formatVersion") !== DRAFT_FORMAT_VERSION ||
    typeof courseId !== "string" ||
    courseId.length === 0 ||
    typeof blockId !== "string" ||
    blockId.length === 0 ||
    !validNonnegativeInteger(courseRevision)
  ) {
    throw new TypeError("Invalid browser draft record.");
  }

  const alternatives = normalizeStoredAlternatives(record.get("alternatives"));
  const verification =
    record.get("verification") === undefined
      ? undefined
      : typeof source === "string" && typeof exerciseRevision === "number"
        ? cloneVerification(record.get("verification"), source, exerciseRevision)
        : (() => {
            throw new TypeError("Invalid browser draft verification.");
          })();
  const state = {
    exerciseRevision,
    source,
    revision,
    alternatives,
    ...(verification ? { verification } : {}),
  };
  if (!isValidDraftState(state)) {
    throw new TypeError("Invalid browser draft record.");
  }

  return {
    formatVersion: DRAFT_FORMAT_VERSION,
    courseId,
    courseRevision,
    blockId,
    ...state,
  };
}

function normalizeCurrentRecord(
  value: unknown,
  courseId: string,
  blockId: string,
): StoredDraft | null {
  if (value === undefined || value === null) return null;
  const draft = normalizeStoredDraft(value);
  if (draft.courseId !== courseId || draft.blockId !== blockId) {
    throw new TypeError("Browser draft key does not match its record.");
  }
  return draft;
}

function validCourseImportOptions(
  value: CourseImportOptions,
): value is CourseImportOptions {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof value.courseId === "string" &&
    value.courseId.length > 0 &&
    validNonnegativeInteger(value.courseRevision) &&
    Array.isArray(value.knownBlockIds) &&
    value.knownBlockIds.every(
      (blockId) => typeof blockId === "string" && blockId.length > 0,
    )
  );
}

function validSaveDraftInput(value: SaveDraftInput): value is SaveDraftInput {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof value.courseId === "string" &&
    value.courseId.length > 0 &&
    validNonnegativeInteger(value.courseRevision) &&
    typeof value.blockId === "string" &&
    value.blockId.length > 0 &&
    validNonnegativeInteger(value.exerciseRevision) &&
    typeof value.source === "string" &&
    validNonnegativeInteger(value.expectedRevision)
  );
}

function validStageDraftAlternativeInput(
  value: StageDraftAlternativeInput,
): value is StageDraftAlternativeInput {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof value.courseId === "string" &&
    value.courseId.length > 0 &&
    validNonnegativeInteger(value.courseRevision) &&
    typeof value.blockId === "string" &&
    value.blockId.length > 0 &&
    validNonnegativeInteger(value.exerciseRevision) &&
    typeof value.source === "string" &&
    validNonnegativeInteger(value.baseRevision) &&
    !Object.prototype.hasOwnProperty.call(value, "expectedRevision")
  );
}

function backupDraftFromStored(draft: StoredDraft): BackupDraft {
  return {
    blockId: draft.blockId,
    courseRevision: draft.courseRevision,
    exerciseRevision: draft.exerciseRevision,
    source: draft.source,
    revision: draft.revision,
    alternatives: draft.alternatives,
    ...(draft.verification ? { verification: draft.verification } : {}),
  };
}

function normalizeVerification(
  verification: unknown,
  draft: Pick<StoredDraft, "exerciseRevision" | "source">,
): DraftVerification | undefined {
  if (verification === undefined || verification === null) {
    return undefined;
  }
  if (draft.source === null) {
    throw new TypeError("Conflict-only drafts cannot contain verification evidence.");
  }
  return cloneVerification(verification, draft.source, draft.exerciseRevision);
}

function sameStoredDraft(
  left: StoredDraft | null,
  right: StoredDraft | null,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function mergeAlternatives(
  ...groups: DraftAlternative[][]
): DraftAlternative[] {
  const merged: DraftAlternative[] = [];
  for (const alternative of groups.flat()) {
    if (!merged.some((existing) => sameAlternative(existing, alternative))) {
      merged.push(alternative);
    }
  }
  return merged;
}

function importedRecord(
  courseId: string,
  incoming: BackupDraft,
  current: StoredDraft | null,
): StoredDraft {
  const keepsCurrentSource =
    incoming.source === null && current !== null && current.source !== null;
  const source = keepsCurrentSource ? current.source : incoming.source;
  const courseRevision = keepsCurrentSource
    ? current.courseRevision
    : incoming.courseRevision;
  const exerciseRevision = keepsCurrentSource
    ? current.exerciseRevision
    : incoming.exerciseRevision;
  const sameCurrentBinding =
    current !== null &&
    source === current.source &&
    courseRevision === current.courseRevision &&
    exerciseRevision === current.exerciseRevision;
  const verification = keepsCurrentSource
    ? current.verification
    : incoming.verification
      ? normalizeVerification(incoming.verification, {
          exerciseRevision: incoming.exerciseRevision,
          source: incoming.source,
        })
      : sameCurrentBinding
        ? current?.verification
        : undefined;
  let alternatives = mergeAlternatives(
    current?.alternatives ?? [],
    incoming.alternatives,
  );

  if (
    current !== null &&
    !keepsCurrentSource &&
    current.source !== null &&
    source !== null &&
    (current.source !== source ||
      current.courseRevision !== courseRevision ||
      current.exerciseRevision !== exerciseRevision ||
      !sameVerification(current.verification, verification))
  ) {
    alternatives = mergeAlternatives(alternatives, [
      {
        source: current.source,
        courseRevision: current.courseRevision,
        exerciseRevision: current.exerciseRevision,
        expectedRevision: current.revision,
        ...(current.verification ? { verification: current.verification } : {}),
      },
    ]);
  }

  const revision =
    source === null
      ? 0
      : current === null
        ? incoming.revision
        : current.revision + 1;

  return {
    formatVersion: DRAFT_FORMAT_VERSION,
    courseId,
    courseRevision,
    blockId: incoming.blockId,
    exerciseRevision,
    source,
    revision,
    alternatives,
    ...(source !== null && verification ? { verification } : {}),
  };
}

function invalidResolveDraftInput(
  input: ResolveDraftInput,
): ResolveDraftInvalidReason | undefined {
  if (typeof input !== "object" || input === null) return "invalid-input";
  if (
    typeof input.courseId !== "string" ||
    input.courseId.length === 0 ||
    typeof input.blockId !== "string" ||
    input.blockId.length === 0
  ) {
    return "invalid-record-key";
  }
  if (!validNonnegativeInteger(input.expectedRevision)) {
    return "invalid-revision";
  }
  if (!validNonnegativeInteger(input.alternativeIndex)) {
    return "invalid-alternative-index";
  }
}

function transactionError(transaction: IDBTransaction): Error {
  return (
    transaction.error ??
    new Error("The browser progress transaction did not complete.")
  );
}

function runTransaction<T>(
  database: IDBDatabase,
  mode: IDBTransactionMode,
  run: (
    transaction: IDBTransaction,
    setResult: (result: T) => void,
    fail: (error: unknown) => void,
  ) => void,
  storeNames: string | string[] = RECORDS_STORE,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction;
    try {
      transaction = database.transaction(storeNames, mode);
    } catch (error) {
      reject(error);
      return;
    }

    let result: T;
    let resultWasSet = false;
    let failure: unknown;
    let failureWasSet = false;
    let settled = false;
    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    transaction.oncomplete = () => {
      if (settled) return;
      if (!resultWasSet) {
        rejectOnce(new Error("The browser progress transaction had no result."));
        return;
      }
      settled = true;
      resolve(result);
    };
    transaction.onerror = () =>
      rejectOnce(
        failureWasSet ? failure : transactionError(transaction),
      );
    transaction.onabort = () =>
      rejectOnce(
        failureWasSet ? failure : transactionError(transaction),
      );
    const fail = (error: unknown) => {
      failure = error;
      failureWasSet = true;
      try {
        transaction.abort();
      } catch {
        rejectOnce(error);
      }
    };

    try {
      run(
        transaction,
        (nextResult) => {
          result = nextResult;
          resultWasSet = true;
        },
        fail,
      );
    } catch (error) {
      fail(error);
    }
  });
}

export function openBrowserStore({
  databaseName,
  onVersionChange,
}: BrowserStoreOptions): Promise<BrowserStore> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(
      new Error("IndexedDB is unavailable in this browser."),
    );
  }

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, DATABASE_VERSION);
    let settled = false;
    let blockedTimeout: ReturnType<typeof setTimeout> | undefined;

    function clearBlockedTimeout(): void {
      if (blockedTimeout !== undefined) {
        clearTimeout(blockedTimeout);
        blockedTimeout = undefined;
      }
    }

    function rejectOpen(error: unknown): void {
      if (settled) return;
      settled = true;
      clearBlockedTimeout();
      reject(error);
    }

    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(RECORDS_STORE)) {
        database.createObjectStore(RECORDS_STORE);
      }
      if (!database.objectStoreNames.contains(GUIDANCE_STORE)) {
        database.createObjectStore(GUIDANCE_STORE);
      }
    };

    request.onblocked = () => {
      if (settled || blockedTimeout !== undefined) return;
      blockedTimeout = setTimeout(() => {
        rejectOpen(
          new Error(
            "The browser progress database is blocked by another tab. Close older tutorial tabs and reload this reader. This tab remains available for editing and partial recovery.",
          ),
        );
      }, BLOCKED_OPEN_TIMEOUT_MS);
    };

    request.onerror = () => {
      rejectOpen(
        request.error ??
          new Error("Unable to open the browser progress store."),
      );
    };

    request.onsuccess = () => {
      const database = request.result;
      if (settled) {
        database.close();
        return;
      }
      settled = true;
      clearBlockedTimeout();
      database.onversionchange = (event) => {
        database.close();
        try {
          onVersionChange?.(event.newVersion);
        } catch {
          // The database is already closed; a notification callback cannot reopen it.
        }
      };
      const previews = new WeakMap<object, StoredImportPreview>();
      resolve({
        loadDraft: (courseId, blockId) =>
          runTransaction(database, "readonly", (transaction, setResult, fail) => {
            const request = transaction
              .objectStore(RECORDS_STORE)
              .get(draftKey(courseId, blockId));
            request.onsuccess = () => {
              try {
                setResult(
                  normalizeCurrentRecord(request.result, courseId, blockId),
                );
              } catch (error) {
                fail(error);
              }
            };
          }),
        loadGuidanceReveal: (identity) => {
          if (!validGuidanceRevealIdentity(identity)) {
            return Promise.reject(
              new TypeError("Invalid browser guidance reveal identity."),
            );
          }
          return runTransaction<StoredGuidanceReveal | null>(
            database,
            "readonly",
            (transaction, setResult, fail) => {
              const request = transaction
                .objectStore(GUIDANCE_STORE)
                .get(
                  guidanceKey(
                    identity.courseId,
                    identity.blockId,
                    identity.guidanceRevision,
                  ),
                );
              request.onsuccess = () => {
                try {
                  setResult(
                    request.result === undefined || request.result === null
                      ? null
                      : normalizeStoredGuidanceReveal(
                          request.result,
                          identity,
                        ),
                  );
                } catch (error) {
                  fail(error);
                }
              };
            },
            GUIDANCE_STORE,
          );
        },
        revealGuidance: (reveal) => {
          if (!validGuidanceRevealInput(reveal)) {
            return Promise.reject(
              new TypeError("Invalid browser guidance reveal input."),
            );
          }
          const identity: GuidanceRevealIdentity = {
            courseId: reveal.courseId,
            blockId: reveal.blockId,
            guidanceRevision: reveal.guidanceRevision,
          };
          return runTransaction(
            database,
            "readwrite",
            (transaction, setResult, fail) => {
              const store = transaction.objectStore(GUIDANCE_STORE);
              const key = guidanceKey(
                identity.courseId,
                identity.blockId,
                identity.guidanceRevision,
              );
              const request = store.get(key);
              request.onsuccess = () => {
                let current: StoredGuidanceReveal | null;
                try {
                  current =
                    request.result === undefined || request.result === null
                      ? null
                      : normalizeStoredGuidanceReveal(
                          request.result,
                          identity,
                        );
                } catch (error) {
                  fail(error);
                  return;
                }
                const hintIds = new Set(current?.hintIds ?? []);
                if (reveal.hintId) hintIds.add(reveal.hintId);
                const saved: StoredGuidanceReveal = {
                  formatVersion: GUIDANCE_FORMAT_VERSION,
                  ...identity,
                  hintIds: [...hintIds].sort(),
                  solutionViewed:
                    current?.solutionViewed === true ||
                    reveal.solutionViewed === true,
                };
                try {
                  store.put(saved, key);
                  setResult(saved);
                } catch (error) {
                  fail(error);
                }
              };
            },
            GUIDANCE_STORE,
          );
        },
        stageDraftAlternative: (draft) => {
          if (!validStageDraftAlternativeInput(draft)) {
            return Promise.reject(
              new TypeError("Invalid browser draft alternative input."),
            );
          }
          let suppliedVerification: DraftVerification | undefined;
          try {
            if (
              draft.verification !== undefined &&
              draft.verification !== null
            ) {
              suppliedVerification = normalizeVerification(
                draft.verification,
                draft,
              );
            }
          } catch (error) {
            return Promise.reject(error);
          }

          const candidate = {
            courseId: draft.courseId,
            courseRevision: draft.courseRevision,
            blockId: draft.blockId,
            exerciseRevision: draft.exerciseRevision,
            source: draft.source,
            baseRevision: draft.baseRevision,
          };
          return runTransaction<void>(
            database,
            "readwrite",
            (transaction, setResult, fail) => {
              const store = transaction.objectStore(RECORDS_STORE);
              const request = store.get(
                draftKey(candidate.courseId, candidate.blockId),
              );
              request.onsuccess = () => {
                let current: StoredDraft | null;
                try {
                  current = normalizeCurrentRecord(
                    request.result,
                    candidate.courseId,
                    candidate.blockId,
                  );
                } catch (error) {
                  fail(error);
                  return;
                }

                const alternative: DraftAlternative = {
                  source: candidate.source,
                  courseRevision: candidate.courseRevision,
                  exerciseRevision: candidate.exerciseRevision,
                  expectedRevision: candidate.baseRevision,
                  ...(suppliedVerification
                    ? { verification: suppliedVerification }
                    : {}),
                };
                const alternatives = current?.alternatives ?? [];
                if (
                  alternatives.some((item) =>
                    sameAlternative(item, alternative),
                  )
                ) {
                  setResult(undefined);
                  return;
                }

                const staged: StoredDraft = {
                  formatVersion: DRAFT_FORMAT_VERSION,
                  courseId: candidate.courseId,
                  courseRevision:
                    current?.courseRevision ?? candidate.courseRevision,
                  blockId: candidate.blockId,
                  exerciseRevision:
                    current?.exerciseRevision ?? candidate.exerciseRevision,
                  source: current?.source ?? null,
                  revision: current?.revision ?? 0,
                  alternatives: [...alternatives, alternative],
                  ...(current?.verification
                    ? { verification: current.verification }
                    : {}),
                };
                try {
                  store.put(
                    staged,
                    draftKey(candidate.courseId, candidate.blockId),
                  );
                  setResult(undefined);
                } catch (error) {
                  fail(error);
                }
              };
            },
          );
        },
        saveDraft: (draft) => {
          if (!validSaveDraftInput(draft)) {
            return Promise.reject(new TypeError("Invalid browser draft input."));
          }
          let suppliedVerification: DraftVerification | undefined;
          try {
            if (draft.verification !== undefined && draft.verification !== null) {
              suppliedVerification = normalizeVerification(draft.verification, draft);
            }
          } catch (error) {
            return Promise.reject(error);
          }

          return runTransaction(database, "readwrite", (transaction, setResult, fail) => {
            const store = transaction.objectStore(RECORDS_STORE);
            const request = store.get(draftKey(draft.courseId, draft.blockId));
            request.onsuccess = () => {
              let current: StoredDraft | null;
              try {
                current = normalizeCurrentRecord(
                  request.result,
                  draft.courseId,
                  draft.blockId,
                );
              } catch (error) {
                fail(error);
                return;
              }
              const currentRevision = current?.revision ?? 0;
              if (currentRevision === draft.expectedRevision) {
                const sameCurrentBinding =
                  current !== null &&
                  current.source === draft.source &&
                  current.courseRevision === draft.courseRevision &&
                  current.exerciseRevision === draft.exerciseRevision;
                let verification: DraftVerification | undefined;
                if (draft.verification === null) {
                  verification = undefined;
                } else if (draft.verification !== undefined) {
                  verification = suppliedVerification;
                } else if (current !== null && sameCurrentBinding) {
                  verification = current.verification;
                }
                if (currentRevision === Number.MAX_SAFE_INTEGER) {
                  fail(new RangeError("Browser draft revision is exhausted."));
                  return;
                }
                const saved: StoredDraft = {
                  formatVersion: DRAFT_FORMAT_VERSION,
                  courseId: draft.courseId,
                  courseRevision: draft.courseRevision,
                  blockId: draft.blockId,
                  exerciseRevision: draft.exerciseRevision,
                  source: draft.source,
                  revision: currentRevision + 1,
                  alternatives: current?.alternatives ?? [],
                  ...(verification ? { verification } : {}),
                };
                try {
                  store.put(saved, draftKey(draft.courseId, draft.blockId));
                  setResult({ status: "saved", revision: saved.revision });
                } catch (error) {
                  fail(error);
                }
                return;
              }

              const alternative: DraftAlternative = {
                source: draft.source,
                courseRevision: draft.courseRevision,
                exerciseRevision: draft.exerciseRevision,
                expectedRevision: draft.expectedRevision,
                ...(suppliedVerification
                  ? { verification: suppliedVerification }
                  : {}),
              };
              const alternatives = current?.alternatives ?? [];
              const conflict: StoredDraft = {
                formatVersion: DRAFT_FORMAT_VERSION,
                courseId: draft.courseId,
                courseRevision: current?.courseRevision ?? draft.courseRevision,
                blockId: draft.blockId,
                exerciseRevision:
                  current?.exerciseRevision ?? draft.exerciseRevision,
                source: current?.source ?? null,
                revision: currentRevision,
                alternatives: alternatives.some((item) =>
                  sameAlternative(item, alternative),
                )
                  ? alternatives
                  : [...alternatives, alternative],
                ...(current?.verification
                  ? { verification: current.verification }
                  : {}),
              };
              try {
                store.put(conflict, draftKey(draft.courseId, draft.blockId));
                setResult({ status: "conflict", currentRevision });
              } catch (error) {
                fail(error);
              }
            };
          });
        },
        resolveDraft: (draft) => {
          const invalidReason = invalidResolveDraftInput(draft);
          if (invalidReason) {
            return Promise.resolve({
              status: "invalid",
              reason: invalidReason,
            });
          }

          return runTransaction(
            database,
            "readwrite",
            (transaction, setResult, fail) => {
              const store = transaction.objectStore(RECORDS_STORE);
              const request = store.get(
                draftKey(draft.courseId, draft.blockId),
              );
              request.onsuccess = () => {
                let current: StoredDraft | null;
                try {
                  current = normalizeCurrentRecord(
                    request.result,
                    draft.courseId,
                    draft.blockId,
                  );
                } catch {
                  setResult({ status: "invalid", reason: "malformed-record" });
                  return;
                }
                const currentRevision = current?.revision ?? 0;
                if (currentRevision !== draft.expectedRevision) {
                  setResult({ status: "conflict", currentRevision });
                  return;
                }

                if (!current) {
                  setResult({
                    status: "invalid",
                    reason: "alternative-index-out-of-range",
                  });
                  return;
                }
                if (draft.alternativeIndex >= current.alternatives.length) {
                  setResult({
                    status: "invalid",
                    reason: "alternative-index-out-of-range",
                  });
                  return;
                }

                const selected = current.alternatives[draft.alternativeIndex];
                const alternatives = current.alternatives.filter(
                  (_, index) => index !== draft.alternativeIndex,
                );
                if (current.source !== null) {
                  alternatives.push({
                    source: current.source,
                    courseRevision: current.courseRevision,
                    exerciseRevision: current.exerciseRevision,
                    expectedRevision: currentRevision,
                    ...(current.verification
                      ? { verification: current.verification }
                      : {}),
                  });
                }
                const saved: StoredDraft = {
                  formatVersion: DRAFT_FORMAT_VERSION,
                  courseId: current.courseId,
                  courseRevision: selected.courseRevision,
                  blockId: current.blockId,
                  exerciseRevision: selected.exerciseRevision,
                  source: selected.source,
                  revision: currentRevision + 1,
                  alternatives,
                  ...(selected.verification
                    ? { verification: selected.verification }
                    : {}),
                };
                try {
                  store.put(saved, draftKey(draft.courseId, draft.blockId));
                  setResult({ status: "saved", revision: saved.revision });
                } catch (error) {
                  fail(error);
                }
              };
            },
          );
        },
        exportCourseBackup: async (courseId, courseRevision) => {
          if (
            typeof courseId !== "string" ||
            courseId.length === 0 ||
            !validNonnegativeInteger(courseRevision)
          ) {
            throw new TypeError("Invalid backup course identity.");
          }
          const { records, guidanceRecords } = await runTransaction<{
            records: unknown[];
            guidanceRecords: unknown[];
          }>(
            database,
            "readonly",
            (transaction, setResult) => {
              const recordsRequest = transaction
                .objectStore(RECORDS_STORE)
                .getAll();
              const guidanceRequest = transaction
                .objectStore(GUIDANCE_STORE)
                .getAll();
              let records: unknown[] | undefined;
              let guidanceRecords: unknown[] | undefined;
              const finish = () => {
                if (records && guidanceRecords) {
                  setResult({ records, guidanceRecords });
                }
              };
              recordsRequest.onsuccess = () => {
                records = recordsRequest.result;
                finish();
              };
              guidanceRequest.onsuccess = () => {
                guidanceRecords = guidanceRequest.result;
                finish();
              };
            },
            [RECORDS_STORE, GUIDANCE_STORE],
          );
          const drafts = records
            .filter(
              (record) =>
                typeof record === "object" &&
                record !== null &&
                (record as Record<string, unknown>).courseId === courseId,
            )
            .map((record) =>
              backupDraftFromStored(normalizeStoredDraft(record)),
            );
          const reveals = guidanceRecords
            .filter(
              (record) =>
                typeof record === "object" &&
                record !== null &&
                (record as Record<string, unknown>).courseId === courseId,
            )
            .map((record) => {
              const reveal = normalizeStoredGuidanceReveal(record);
              return {
                blockId: reveal.blockId,
                guidanceRevision: reveal.guidanceRevision,
                hintIds: reveal.hintIds,
                solutionViewed: reveal.solutionViewed,
              };
            });
          return serializeBackup({
            schemaVersion: 2,
            courseId,
            courseRevision,
            drafts,
            reveals,
          });
        },
        previewCourseImport: (raw, options) => {
          if (!validCourseImportOptions(options)) {
            return Promise.resolve({
              status: "rejected",
              reason: "malformed",
            });
          }
          const parsed = parseBackup(
            raw,
            options.courseId,
            options.courseRevision,
          );
          if (parsed.status !== "valid") return Promise.resolve(parsed);
          const backup = parsed.backup;

          const knownIds = new Set(options.knownBlockIds);
          const records = new Map<string, StoredDraft | null>();
          return runTransaction<{
            records: Map<string, StoredDraft | null>;
            malformed: boolean;
          }>(
            database,
            "readonly",
            (transaction, setResult) => {
              const store = transaction.objectStore(RECORDS_STORE);
              let remaining = backup.drafts.length;
              let malformed = false;
              const finish = () =>
                setResult({ records, malformed });
              if (remaining === 0) {
                finish();
                return;
              }

              for (const draft of backup.drafts) {
                const request = store.get(
                  draftKey(options.courseId, draft.blockId),
                );
                request.onsuccess = () => {
                  try {
                    records.set(
                      draft.blockId,
                      normalizeCurrentRecord(
                        request.result,
                        options.courseId,
                        draft.blockId,
                      ),
                    );
                  } catch {
                    malformed = true;
                  }
                  remaining -= 1;
                  if (remaining === 0) finish();
                };
              }
            },
          ).then(({ records: snapshot, malformed }): CourseImportPreview => {
            if (malformed) return { status: "rejected", reason: "malformed" };
            const existingIds = backup.drafts
              .filter((draft) => snapshot.get(draft.blockId) !== null)
              .map((draft) => draft.blockId);
            const additions = backup.drafts
              .filter((draft) => snapshot.get(draft.blockId) === null)
              .map((draft) => draft.blockId);
            const unknownIds = backup.drafts
              .filter((draft) => !knownIds.has(draft.blockId))
              .map((draft) => draft.blockId);
            const incoming = backup.drafts.map((draft) =>
              Object.freeze({
                blockId: draft.blockId,
                hasPrimarySource: draft.source !== null,
                alternativeCount: draft.alternatives.length,
              }),
            );
            const incomingGuidance =
              backup.schemaVersion === 2
                ? backup.reveals.map((reveal) =>
                    Object.freeze({
                      blockId: reveal.blockId,
                      guidanceRevision: reveal.guidanceRevision,
                      hintIds: Object.freeze([...reveal.hintIds]),
                      solutionViewed: reveal.solutionViewed,
                      unknownToCourse: !knownIds.has(reveal.blockId),
                    }),
                  )
                : [];
            const preview: ReadyCourseImportPreview = Object.freeze({
              status: "ready",
              existingIds: Object.freeze(existingIds),
              additions: Object.freeze(additions),
              unknownIds: Object.freeze(unknownIds),
              incoming: Object.freeze(incoming),
              incomingGuidance: Object.freeze(incomingGuidance),
            });
            previews.set(preview, { backup, records: snapshot });
            return preview;
          });
        },
        applyCourseImport: (preview) => {
          const details =
            typeof preview === "object" && preview !== null
              ? previews.get(preview)
              : undefined;
          if (!details) {
            return Promise.resolve({ status: "invalid-preview" });
          }

          return runTransaction(
            database,
            "readwrite",
            (transaction, setResult, fail) => {
              const store = transaction.objectStore(RECORDS_STORE);
              const guidanceStore = transaction.objectStore(GUIDANCE_STORE);
              const currentRecords = new Map<string, StoredDraft | null>();
              const currentGuidance = new Map<
                string,
                StoredGuidanceReveal | null
              >();
              const reveals =
                details.backup.schemaVersion === 2
                  ? details.backup.reveals
                  : [];
              let remaining = details.backup.drafts.length + reveals.length;
              const finish = () => {
                for (const draft of details.backup.drafts) {
                  if (
                    !sameStoredDraft(
                      currentRecords.get(draft.blockId) ?? null,
                      details.records.get(draft.blockId) ?? null,
                    )
                  ) {
                    setResult({ status: "stale-preview" });
                    return;
                  }
                }

                try {
                  for (const draft of details.backup.drafts) {
                    const next = importedRecord(
                      details.backup.courseId,
                      draft,
                      currentRecords.get(draft.blockId) ?? null,
                    );
                    store.put(next, draftKey(details.backup.courseId, draft.blockId));
                  }
                  for (const reveal of reveals) {
                    const current =
                      currentGuidance.get(
                        JSON.stringify([reveal.blockId, reveal.guidanceRevision]),
                      ) ?? null;
                    const merged: StoredGuidanceReveal = {
                      formatVersion: GUIDANCE_FORMAT_VERSION,
                      courseId: details.backup.courseId,
                      blockId: reveal.blockId,
                      guidanceRevision: reveal.guidanceRevision,
                      hintIds: [
                        ...new Set([
                          ...(current?.hintIds ?? []),
                          ...reveal.hintIds,
                        ]),
                      ].sort(),
                      solutionViewed: Boolean(
                        current?.solutionViewed || reveal.solutionViewed,
                      ),
                    };
                    guidanceStore.put(
                      merged,
                      guidanceKey(
                        details.backup.courseId,
                        reveal.blockId,
                        reveal.guidanceRevision,
                      ),
                    );
                  }
                  setResult({ status: "applied" });
                } catch (error) {
                  fail(error);
                }
              };
              if (remaining === 0) {
                finish();
                return;
              }

              for (const draft of details.backup.drafts) {
                const request = store.get(
                  draftKey(details.backup.courseId, draft.blockId),
                );
                request.onsuccess = () => {
                  try {
                    currentRecords.set(
                      draft.blockId,
                      normalizeCurrentRecord(
                        request.result,
                        details.backup.courseId,
                        draft.blockId,
                      ),
                    );
                  } catch (error) {
                    fail(error);
                    return;
                  }
                  remaining -= 1;
                  if (remaining === 0) finish();
                };
              }
              for (const reveal of reveals) {
                const identity = {
                  courseId: details.backup.courseId,
                  blockId: reveal.blockId,
                  guidanceRevision: reveal.guidanceRevision,
                };
                const request = guidanceStore.get(
                  guidanceKey(
                    details.backup.courseId,
                    reveal.blockId,
                    reveal.guidanceRevision,
                  ),
                );
                request.onsuccess = () => {
                  try {
                    currentGuidance.set(
                      JSON.stringify([reveal.blockId, reveal.guidanceRevision]),
                      request.result === undefined || request.result === null
                        ? null
                        : normalizeStoredGuidanceReveal(
                            request.result,
                            identity,
                          ),
                    );
                  } catch (error) {
                    fail(error);
                    return;
                  }
                  remaining -= 1;
                  if (remaining === 0) finish();
                };
              }
            },
            [RECORDS_STORE, GUIDANCE_STORE],
          );
        },
        close: () => database.close(),
      });
    };
  });
}
