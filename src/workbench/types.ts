import type {
  BackupDraft,
  BackupGuidanceReveal,
  JsonValue,
} from "../progress/backup";

export type RuntimeFailureKind =
  | "compile-error"
  | "execution-error"
  | "runtime-error"
  | "incomplete"
  | "timeout"
  | "cancelled"
  | "service-error";

export type RuntimeFailure = {
  kind: RuntimeFailureKind;
  stdout?: string;
  details?: string;
};

export type RuntimeResult =
  { kind: "success"; stdout: string; details?: string } | RuntimeFailure;

export type FormatResult =
  { kind: "success"; source: string; details?: string } | RuntimeFailure;

export interface VerificationEvidence {
  passed: boolean;
  source: string;
  exerciseRevision: number;
  checkRevision: number;
  executionKey: string;
  evidence: JsonValue;
}

export interface WorkbenchStoredVerification extends VerificationEvidence {
  passed: true;
}

export type CheckResult =
  | {
      kind: "success";
      stdout?: string;
      details?: string;
      verification?: VerificationEvidence;
    }
  | RuntimeFailure;

export interface WorkbenchOperationSnapshot {
  operation: "Run" | "Check";
  source: string;
  result: RuntimeResult | CheckResult;
  visibleResult: string;
}

export interface WorkbenchOperationStart {
  operation: "Run" | "Check";
  source: string;
}

export interface RuntimeRequest {
  source: string;
}

export interface CheckRequest extends RuntimeRequest {
  exerciseRevision: number;
  checkRevision: number;
}

export interface WorkbenchCheckOperation {
  executionKey: string;
  execute(
    this: WorkbenchCheckOperation,
    request: CheckRequest,
  ): Promise<unknown>;
}

interface WorkbenchRuntimeBase {
  languageId: string;
  cancel?: () => void;
  run?: (this: WorkbenchRuntime, request: RuntimeRequest) => Promise<unknown>;
  format?: (
    this: WorkbenchRuntime,
    request: RuntimeRequest,
  ) => Promise<unknown>;
}

export type WorkbenchRuntime = WorkbenchRuntimeBase &
  ({ check: WorkbenchCheckOperation } | { check?: never });

export type WorkbenchRuntimeWithCheck = WorkbenchRuntimeBase & {
  check: WorkbenchCheckOperation;
};

export interface WorkbenchEditor {
  getSource(): string;
  /**
   * Apply the source before returning. A programmatic replacement may call
   * `WorkbenchEditorFactoryOptions.onSourceChange` synchronously or omit that
   * callback; a delayed callback for the replacement is unsupported.
   */
  replaceSource(source: string): void;
  destroy(): void;
}

export interface WorkbenchEditorFactoryOptions {
  container: HTMLElement;
  initialSource: string;
  label: string;
  onSourceChange(source: string): void;
}

export type WorkbenchEditorFactory = (
  options: WorkbenchEditorFactoryOptions,
) => WorkbenchEditor;

export interface WorkbenchStore {
  loadDraft(
    courseId: string,
    blockId: string,
  ): Promise<WorkbenchStoredDraft | null>;
  saveDraft(draft: WorkbenchSaveDraftInput): Promise<WorkbenchSaveDraftResult>;
  stageDraftAlternative?(
    draft: WorkbenchStageDraftAlternativeInput,
  ): Promise<void>;
  resolveDraft?(
    draft: WorkbenchResolveDraftInput,
  ): Promise<WorkbenchResolveDraftResult>;
  exportCourseBackup?(
    courseId: string,
    courseRevision: number,
  ): Promise<string>;
}

export interface WorkbenchResolveDraftInput {
  courseId: string;
  blockId: string;
  expectedRevision: number;
  alternativeIndex: number;
}

export type WorkbenchResolveDraftResult =
  WorkbenchSaveDraftResult | { status: "invalid"; reason: string };

export interface WorkbenchStoredAlternative {
  source: string;
  courseRevision: number;
  exerciseRevision: number;
  expectedRevision: number;
  verification?: WorkbenchStoredVerification;
}

export interface WorkbenchStoredDraft {
  courseId: string;
  courseRevision?: unknown;
  blockId: string;
  exerciseRevision?: unknown;
  source: string | null;
  revision: number;
  alternatives: unknown[];
  verification?: WorkbenchStoredVerification | null;
}

export interface WorkbenchSaveDraftInput {
  courseId: string;
  courseRevision: number;
  blockId: string;
  exerciseRevision: number;
  source: string;
  expectedRevision: number;
  verification?: WorkbenchStoredVerification | null;
}

export type WorkbenchStageDraftAlternativeInput = Omit<
  WorkbenchSaveDraftInput,
  "expectedRevision"
> & { baseRevision: number };

export type WorkbenchSaveDraftResult =
  | { status: "saved"; revision: number }
  | { status: "conflict"; currentRevision: number };

interface WorkbenchOptionsBase {
  element: HTMLElement;
  courseId: string;
  courseRevision: number;
  blockId: string;
  exerciseRevision: number;
  initialSource: string;
  store: WorkbenchStore | null;
  enhancedEditor?: WorkbenchEditorFactory;
  storageError?: string | null;
  getGuidanceReveals?: () => readonly BackupGuidanceReveal[];
  showBackupButton?: boolean;
  onOperationStart?: (submission: WorkbenchOperationStart) => void;
  onOperationComplete?: (snapshot: WorkbenchOperationSnapshot) => void;
  onCurrentSourceVerified?: () => void;
  /** Withdraw transient check-gated actions without changing stored verification. */
  onCurrentCheckEligibilityInvalidated?: () => void;
}

type CheckRevisionFor<Runtime extends WorkbenchRuntime> = Runtime extends {
  check: WorkbenchCheckOperation;
}
  ? { checkRevision: number }
  : { checkRevision?: never };

export type WorkbenchOptions<
  Runtime extends WorkbenchRuntime = WorkbenchRuntime,
> = WorkbenchOptionsBase & CheckRevisionFor<Runtime> & { runtime: Runtime };

export interface WorkbenchDepartureReceipt {
  status: "saved" | "recoverable" | "unavailable";
  isCurrent(): boolean;
}

export interface CurrentBackupDraftSnapshot {
  blockId: string;
  courseRevision: number;
  exerciseRevision: number;
  source: string;
  generation: number;
  verificationDisposition: "unchanged" | "invalidated" | "checked";
  verification: WorkbenchStoredVerification | undefined;
}

export interface WorkbenchBackupContribution {
  current: CurrentBackupDraftSnapshot;
  recoveryDraft: BackupDraft | undefined;
  fullCourseBackupSafe: boolean;
}

export interface MountedWorkbench {
  initialDraftLoadFailed: boolean;
  getBackupContribution?(): WorkbenchBackupContribution;
  prepareDeparture(): Promise<WorkbenchDepartureReceipt>;
  dispose(): void;
}
