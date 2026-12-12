export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface DraftAlternative {
  source: string;
  courseRevision: number;
  exerciseRevision: number;
  expectedRevision: number;
  verification?: DraftVerification;
}

export interface DraftVerification {
  passed: true;
  source: string;
  exerciseRevision: number;
  checkRevision: number;
  executionKey: string;
  evidence: JsonValue;
}

export interface DraftState {
  exerciseRevision: number;
  source: string | null;
  revision: number;
  alternatives: DraftAlternative[];
  verification?: DraftVerification;
}

function validRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validAlternative(value: unknown): value is DraftAlternative {
  if (typeof value !== "object" || value === null) return false;
  const alternative = value as Record<string, unknown>;
  const metadataIsValid =
    typeof alternative.source === "string" &&
    validRevision(alternative.courseRevision) &&
    validRevision(alternative.exerciseRevision) &&
    validRevision(alternative.expectedRevision);
  if (!metadataIsValid || alternative.verification === undefined) {
    return metadataIsValid;
  }
  return (
    validVerification(alternative.verification) &&
    alternative.verification.source === alternative.source &&
    alternative.verification.exerciseRevision === alternative.exerciseRevision
  );
}

function validVerification(value: unknown): value is DraftVerification {
  if (typeof value !== "object" || value === null) return false;
  const verification = value as Record<string, unknown>;
  return (
    verification.passed === true &&
    typeof verification.source === "string" &&
    validRevision(verification.exerciseRevision) &&
    validRevision(verification.checkRevision) &&
    typeof verification.executionKey === "string" &&
    verification.executionKey.length > 0 &&
    verification.evidence !== null &&
    verification.evidence !== undefined &&
    !(typeof verification.evidence === "string" &&
      verification.evidence.trim().length === 0)
  );
}

export function isValidDraftState(value: unknown): value is DraftState {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Record<string, unknown>;
  if (
    !validRevision(state.exerciseRevision) ||
    !validRevision(state.revision) ||
    !Array.isArray(state.alternatives) ||
    !state.alternatives.every(validAlternative)
  ) {
    return false;
  }

  if (state.source === null) {
    return (
      state.revision === 0 &&
      state.alternatives.length > 0 &&
      state.verification === undefined
    );
  }
  if (typeof state.source !== "string" || state.revision < 1) return false;
  if (state.verification === undefined) return true;
  return (
    validVerification(state.verification) &&
    state.verification.source === state.source &&
    state.verification.exerciseRevision === state.exerciseRevision
  );
}
