import type {
  BackupAlternative,
  BackupDraft,
  BackupGuidanceReveal,
  BackupVerification,
  ProgressBackup,
  ProgressBackupV2,
} from "../progress/backup";
import type { JsonValue } from "../progress/backup";
import type {
  CurrentBackupDraftSnapshot,
  WorkbenchBackupContribution,
  WorkbenchStoredVerification,
} from "./types";

export type VerificationDisposition = "unchanged" | "invalidated" | "checked";

export function overlayCurrentDraftBackup(
  backup: ProgressBackup,
  current: CurrentBackupDraftSnapshot,
  retainedReveals: readonly BackupGuidanceReveal[] = [],
): ProgressBackupV2 {
  const index = backup.drafts.findIndex(
    (draft) => draft.blockId === current.blockId,
  );
  const existing = index < 0 ? undefined : backup.drafts[index];
  const merged = mergeCurrentDraft(existing, current);
  const drafts = [...backup.drafts];
  if (merged !== existing) {
    if (index < 0) drafts.push(merged);
    else drafts[index] = merged;
  }
  return {
    schemaVersion: 2,
    courseId: backup.courseId,
    courseRevision: backup.courseRevision,
    drafts,
    reveals: mergeGuidanceReveals(
      backup.schemaVersion === 2 ? backup.reveals : [],
      retainedReveals,
    ),
  };
}

export function overlayCurrentDraftBackups(
  backup: ProgressBackup,
  contributions: readonly WorkbenchBackupContribution[],
  retainedReveals: readonly BackupGuidanceReveal[] = [],
): ProgressBackupV2 {
  let result: ProgressBackupV2 = {
    schemaVersion: 2,
    courseId: backup.courseId,
    courseRevision: backup.courseRevision,
    drafts: backup.drafts,
    reveals: backup.schemaVersion === 2 ? backup.reveals : [],
  };
  for (const { current } of contributions) {
    result = overlayCurrentDraftBackup(result, current);
  }
  return {
    ...result,
    reveals: mergeGuidanceReveals(result.reveals, retainedReveals),
  };
}

export function createCurrentDraftRecoveryBackup(
  courseId: string,
  courseRevision: number,
  current: CurrentBackupDraftSnapshot,
  knownDraft: BackupDraft | undefined,
  retainedReveals: readonly BackupGuidanceReveal[] = [],
): ProgressBackupV2 {
  const draft = mergeCurrentDraft(knownDraft, current);
  return {
    schemaVersion: 2,
    courseId,
    courseRevision,
    drafts: [draft],
    reveals: mergeGuidanceReveals([], retainedReveals),
  };
}

export function createCourseDraftRecoveryBackup(
  courseId: string,
  courseRevision: number,
  contributions: readonly WorkbenchBackupContribution[],
  retainedReveals: readonly BackupGuidanceReveal[] = [],
): ProgressBackupV2 {
  return {
    schemaVersion: 2,
    courseId,
    courseRevision,
    drafts: contributions.map(({ current, recoveryDraft }) =>
      mergeCurrentDraft(recoveryDraft, current),
    ),
    reveals: mergeGuidanceReveals([], retainedReveals),
  };
}

function mergeGuidanceReveals(
  existing: readonly BackupGuidanceReveal[],
  retained: readonly BackupGuidanceReveal[],
): BackupGuidanceReveal[] {
  const merged = new Map<string, BackupGuidanceReveal>();
  for (const reveal of [...existing, ...retained]) {
    const key = JSON.stringify([reveal.blockId, reveal.guidanceRevision]);
    const previous = merged.get(key);
    merged.set(key, {
      blockId: reveal.blockId,
      guidanceRevision: reveal.guidanceRevision,
      hintIds: [
        ...new Set([...(previous?.hintIds ?? []), ...reveal.hintIds]),
      ].sort(),
      solutionViewed: Boolean(
        previous?.solutionViewed || reveal.solutionViewed,
      ),
    });
  }
  return [...merged.values()].sort((left, right) =>
    left.blockId < right.blockId
      ? -1
      : left.blockId > right.blockId
        ? 1
        : left.guidanceRevision - right.guidanceRevision,
  );
}

function mergeCurrentDraft(
  existing: BackupDraft | undefined,
  current: CurrentBackupDraftSnapshot,
): BackupDraft {
  if (!existing) return currentDraft(current, 1, []);
  if (
    existing.source === null &&
    current.verificationDisposition === "unchanged"
  ) {
    return existing;
  }

  const verificationChanged =
    current.verification !== undefined &&
    !sameVerification(current.verification, existing.verification);
  const verifiedBindingChanged =
    current.verification !== undefined &&
    (existing.courseRevision !== current.courseRevision ||
      existing.exerciseRevision !== current.exerciseRevision);
  if (
    existing.source === current.source &&
    !verificationChanged &&
    !verifiedBindingChanged &&
    !(
      current.verificationDisposition === "invalidated" &&
      existing.verification !== undefined
    )
  ) {
    return existing;
  }

  const alternatives = [...existing.alternatives];
  if (existing.source !== null) {
    alternatives.unshift({
      source: existing.source,
      courseRevision: existing.courseRevision,
      exerciseRevision: existing.exerciseRevision,
      expectedRevision: existing.revision,
      ...(existing.verification ? { verification: existing.verification } : {}),
    });
  }
  return currentDraft(
    current,
    nextRevision(existing.revision),
    uniqueAlternatives(alternatives),
  );
}

function currentDraft(
  current: CurrentBackupDraftSnapshot,
  revision: number,
  alternatives: BackupAlternative[],
): BackupDraft {
  return {
    blockId: current.blockId,
    courseRevision: current.courseRevision,
    exerciseRevision: current.exerciseRevision,
    source: current.source,
    revision,
    alternatives: uniqueAlternatives(alternatives),
    ...(current.verification ? { verification: current.verification } : {}),
  };
}

function uniqueAlternatives(
  alternatives: BackupAlternative[],
): BackupAlternative[] {
  const result: BackupAlternative[] = [];
  for (const alternative of alternatives) {
    if (!result.some((other) => sameAlternative(other, alternative))) {
      result.push(alternative);
    }
  }
  return result;
}

function sameAlternative(
  left: BackupAlternative,
  right: BackupAlternative,
): boolean {
  return (
    left.source === right.source &&
    left.courseRevision === right.courseRevision &&
    left.exerciseRevision === right.exerciseRevision &&
    left.expectedRevision === right.expectedRevision &&
    sameVerification(left.verification, right.verification)
  );
}

function sameVerification(
  left: BackupVerification | undefined,
  right: BackupVerification | undefined,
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

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function nextRevision(revision: number): number {
  if (
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    revision === Number.MAX_SAFE_INTEGER
  ) {
    throw new Error("The draft revision is outside the backup range.");
  }
  return Math.max(1, revision + 1);
}
