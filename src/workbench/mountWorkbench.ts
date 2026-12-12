import { history, historyKeymap } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { parseBackup, serializeBackup } from "../progress/backup";
import type {
  BackupAlternative,
  BackupDraft,
  BackupGuidanceReveal,
  JsonValue,
} from "../progress/backup";
import {
  createCurrentDraftRecoveryBackup,
  overlayCurrentDraftBackup,
  type VerificationDisposition,
} from "./backupExport";
import type {
  CheckResult,
  CurrentBackupDraftSnapshot,
  FormatResult,
  MountedWorkbench,
  RuntimeFailure,
  RuntimeFailureKind,
  RuntimeResult,
  VerificationEvidence,
  WorkbenchEditorFactory,
  WorkbenchOptions,
  WorkbenchOperationSnapshot,
  WorkbenchOperationStart,
  WorkbenchRuntime,
  WorkbenchBackupContribution,
  WorkbenchStoredAlternative,
  WorkbenchStoredDraft,
  WorkbenchStoredVerification,
} from "./types";

interface Editor {
  getSource(): string;
  replaceSource(source: string): void;
  destroy(): void;
}

interface CheckSubmission {
  source: string;
  sourceGeneration: number;
  exerciseRevision: number;
  checkRevision: number;
  executionKey: string;
}

interface VerifiedSubmission {
  verification: VerificationEvidence;
  sourceGeneration: number;
}

const FAILURE_KINDS = new Set<RuntimeFailureKind>([
  "compile-error",
  "execution-error",
  "runtime-error",
  "incomplete",
  "timeout",
  "cancelled",
  "service-error",
]);
const ACTIVE_MOUNTS = new WeakMap<HTMLElement, ActiveWorkbenchMount>();
const DRAFT_SAVE_DELAY_MS = 180;

interface ActiveWorkbenchMount {
  token: symbol;
  dispose?: () => void;
}

interface PendingDraftSave {
  source: string;
  sourceGeneration: number;
  verification: WorkbenchStoredVerification | null;
  verificationDisposition: VerificationDisposition;
}

interface LocalDraftCandidate {
  source: string;
  sourceGeneration: number;
  courseRevision: number;
  exerciseRevision: number;
  verification: WorkbenchStoredVerification | null;
  verificationDisposition: VerificationDisposition;
}

interface IndexedStoredAlternative {
  index: number;
  alternative: WorkbenchStoredAlternative;
}

interface ActiveDraftConflict {
  expectedRevision: number;
  submitted: LocalDraftCandidate;
}

interface AlternativeStagingContext {
  baseRevision: number;
  preservedCandidate?: LocalDraftCandidate;
}

type SourceReplacementOrigin = "stored" | "format";

type DraftChoiceMode =
  | "history"
  | "conflict-only"
  | "active-conflict"
  | "stale-resolution"
  | "post-resolution-edit";

type WorkbenchOperation = "Run" | "Check" | "Format";

export async function mountWorkbench<Runtime extends WorkbenchRuntime>(
  options: WorkbenchOptions<Runtime>,
): Promise<MountedWorkbench> {
  const {
    element,
    blockId,
    runtime,
    exerciseRevision,
    courseId,
    courseRevision,
    store,
    storageError,
  } = options;
  const checkOperation = runtime.check;
  const checkConfig =
    checkOperation &&
    isNonnegativeInteger(options.checkRevision) &&
    typeof checkOperation.executionKey === "string" &&
    checkOperation.executionKey.length > 0
      ? {
          checkRevision: options.checkRevision,
          executionKey: checkOperation.executionKey,
        }
      : undefined;
  if (checkOperation && !checkConfig) {
    throw new TypeError(
      "A Check operation requires a valid check revision and execution key.",
    );
  }
  const checkRevision = checkConfig?.checkRevision;
  const executionKey = checkConfig?.executionKey;
  const token = Symbol("workbench-mount");
  const previousMount = ACTIVE_MOUNTS.get(element);
  ACTIVE_MOUNTS.set(element, { token });
  previousMount?.dispose?.();
  element.replaceChildren();

  const isCurrentMount = () => ACTIVE_MOUNTS.get(element)?.token === token;
  let initialSource = options.initialSource;
  let initialVerification: unknown;
  let initialDraftCourseRevision: unknown;
  let initialDraftExerciseRevision: unknown;
  let storedDraft: WorkbenchStoredDraft | undefined;
  let storedAlternatives: IndexedStoredAlternative[] = [];
  let draftChoiceMode: DraftChoiceMode | undefined;
  let activeDraftConflict: ActiveDraftConflict | undefined;
  let alternativeStagingContext: AlternativeStagingContext | undefined;
  let choiceLoadError: string | undefined;
  let choicesLoading = false;
  let choiceActionPending = false;
  let choiceActionPromise: Promise<void> | undefined;
  let draftRevision = 0;
  let persistedSource: string | undefined;
  let saveState: "ready" | "conflict" | "resolving" | "unavailable" = "ready";
  let initialSaveMessage = "";
  let saveError = storageError ?? undefined;
  let initialDraftLoadFailed = false;

  if (!store || storageError) {
    saveState = "unavailable";
    initialSaveMessage = "Saving unavailable.";
  } else {
    try {
      const draft = await store.loadDraft(courseId, blockId);
      if (!isCurrentMount()) return emptyWorkbench();
      if (draft) {
        if (!isStoredDraft(draft, courseId, blockId)) {
          throw new Error("The saved draft is invalid.");
        }
        storedDraft = draft;
        storedAlternatives = indexedAlternatives(draft.alternatives);
        draftRevision = draft.revision;
        if (draft.source !== null) {
          initialSource = draft.source;
          persistedSource = draft.source;
          initialVerification = draft.verification;
          initialDraftCourseRevision = draft.courseRevision;
          initialDraftExerciseRevision = draft.exerciseRevision;
        }
        if (draft.source === null) {
          saveState = "conflict";
          draftChoiceMode = "conflict-only";
          alternativeStagingContext = { baseRevision: draft.revision };
          initialSaveMessage =
            "Draft conflict detected; local edits are kept and saving is paused.";
        } else {
          if (storedAlternatives.length > 0) draftChoiceMode = "history";
          initialSaveMessage = "Saved in this browser.";
        }
      }
    } catch (error) {
      if (!isCurrentMount()) return emptyWorkbench();
      saveState = "unavailable";
      initialSaveMessage = "Saving unavailable.";
      saveError = errorMessage(error);
      initialDraftLoadFailed = true;
    }
  }
  if (!isCurrentMount()) return emptyWorkbench();

  const group = document.createElement("div");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", `${blockId} workbench`);

  const controls = document.createElement("div");
  const stopButton = document.createElement("button");
  stopButton.type = "button";
  stopButton.textContent = "Stop";
  stopButton.setAttribute("aria-label", `Stop ${blockId}`);
  stopButton.hidden = true;
  const result = document.createElement("div");
  result.setAttribute("aria-live", "polite");
  result.setAttribute("aria-label", `Result ${blockId}`);
  const verificationStatus = document.createElement("div");
  verificationStatus.setAttribute("aria-live", "polite");
  verificationStatus.setAttribute("aria-label", `Verification ${blockId}`);
  const saveStatus = document.createElement("div");
  saveStatus.setAttribute("role", "status");
  saveStatus.setAttribute("aria-label", `Save status ${blockId}`);
  const backupStatus = document.createElement("div");
  backupStatus.setAttribute("role", "status");
  backupStatus.setAttribute("aria-label", `Backup status ${blockId}`);
  const draftChoices = document.createElement("div");
  draftChoices.setAttribute("aria-label", `Draft choices ${blockId}`);
  group.append(
    controls,
    result,
    verificationStatus,
    saveStatus,
    backupStatus,
    draftChoices,
  );
  setSaveStatus(saveStatus, initialSaveMessage, saveError);
  if (saveState === "unavailable") {
    setBackupStatus(backupStatus, currentDraftRecoveryMessage());
  }

  function notifyOperationComplete(
    operation: WorkbenchOperationSnapshot["operation"],
    source: string,
    normalizedResult: WorkbenchOperationSnapshot["result"],
  ): void {
    try {
      options.onOperationComplete?.({
        operation,
        source,
        result: normalizedResult,
        visibleResult:
          (result as HTMLElement & { innerText?: string }).innerText ??
          result.textContent ??
          "",
      });
    } catch {
      // A listener must not interrupt the workbench operation lifecycle.
    }
  }

  function notifyOperationStart(
    operation: WorkbenchOperationStart["operation"],
    source: string,
  ): void {
    try {
      options.onOperationStart?.({ operation, source });
    } catch {
      // A listener must not interrupt the workbench operation lifecycle.
    }
  }

  function notifyCurrentCheckEligibilityInvalidated(): void {
    try {
      options.onCurrentCheckEligibilityInvalidated?.();
    } catch {
      // A listener must not interrupt the workbench source lifecycle.
    }
  }

  let disposed = false;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let saveInFlight = false;
  let saveInFlightPromise: Promise<void> | undefined;
  let pendingSave: PendingDraftSave | undefined;
  const pendingOperations = new Map<symbol, WorkbenchOperation>();
  const currentOperations = new Map<WorkbenchOperation, symbol>();
  let applyingStoredSource = false;
  let sourceGeneration = 0;
  let departureGeneration = 0;
  let currentSource = initialSource;
  let verificationDisposition: VerificationDisposition = "unchanged";
  const latestVerdicts = new Map<string, VerificationEvidence>();
  const restoredVerification =
    normalizeVerificationEvidence(initialVerification);
  const restoredSubmission = createCheckSubmission(
    initialSource,
    sourceGeneration,
  );
  let currentVerification: VerifiedSubmission | undefined =
    restoredVerification &&
    restoredSubmission &&
    initialDraftCourseRevision === courseRevision &&
    initialDraftExerciseRevision === exerciseRevision &&
    matchesPassingSubmission(restoredVerification, restoredSubmission)
      ? { verification: restoredVerification, sourceGeneration }
      : undefined;
  let lastSuccessfulVerification = currentVerification;
  let verificationMessage: string | undefined;

  const hasCurrentVerification = () => {
    if (!currentVerification) return false;
    const { verification, sourceGeneration: verifiedGeneration } =
      currentVerification;
    return (
      verifiedGeneration === sourceGeneration &&
      verification.source === currentSource &&
      verification.exerciseRevision === exerciseRevision &&
      checkRevision !== undefined &&
      executionKey !== undefined &&
      verification.checkRevision === checkRevision &&
      verification.executionKey === executionKey
    );
  };

  function createCheckSubmission(
    source: string,
    submissionGeneration: number,
  ): CheckSubmission | undefined {
    if (!checkConfig) {
      return undefined;
    }
    return {
      source,
      sourceGeneration: submissionGeneration,
      exerciseRevision,
      checkRevision: checkConfig.checkRevision,
      executionKey: checkConfig.executionKey,
    };
  }

  const updateVerificationStatus = () => {
    verificationStatus.replaceChildren();
    const status = document.createElement("p");
    if (hasCurrentVerification()) {
      status.textContent = "Current source verified.";
    } else if (verificationMessage) {
      status.textContent = verificationMessage;
    } else if (lastSuccessfulVerification) {
      status.textContent =
        "Earlier submission was verified; current edits are unverified.";
    } else {
      return;
    }
    verificationStatus.append(status);
  };
  updateVerificationStatus();

  function updateStopVisibility(): void {
    stopButton.hidden = pendingOperations.size === 0;
  }

  function beginOperation(operation: WorkbenchOperation): symbol {
    const previous = currentOperations.get(operation);
    if (previous) pendingOperations.delete(previous);
    const token = Symbol(operation);
    pendingOperations.set(token, operation);
    currentOperations.set(operation, token);
    updateStopVisibility();
    return token;
  }

  function isCurrentOperation(token: symbol): boolean {
    const operation = pendingOperations.get(token);
    return (
      !disposed &&
      operation !== undefined &&
      currentOperations.get(operation) === token
    );
  }

  function finishOperation(token: symbol): void {
    const operation = pendingOperations.get(token);
    if (operation === undefined) return;
    pendingOperations.delete(token);
    if (currentOperations.get(operation) === token) {
      currentOperations.delete(operation);
    }
    updateStopVisibility();
  }

  stopButton.addEventListener("click", () => {
    if (pendingOperations.size === 0) return;
    const cancelledOperations = [...new Set(pendingOperations.values())];
    pendingOperations.clear();
    currentOperations.clear();
    updateStopVisibility();

    let cancellationError: unknown;
    try {
      runtime.cancel?.();
    } catch (error) {
      cancellationError = error;
    }

    result.replaceChildren();
    const status = document.createElement("p");
    status.textContent = `${cancelledOperations.join(" and ")} cancelled.`;
    result.append(status);
    if (cancellationError !== undefined) {
      const failure = document.createElement("p");
      failure.textContent =
        "Runtime cancellation failed; local results will be ignored.";
      result.append(failure);
      appendDetails(result, errorMessage(cancellationError));
    }
    if (cancelledOperations.includes("Check")) {
      verificationMessage = "Check cancelled.";
      updateVerificationStatus();
    }
  });

  const onSourceChange = (source: string) => {
    departureGeneration += 1;
    if (!applyingStoredSource) {
      if (currentVerification && hasCurrentVerification()) {
        lastSuccessfulVerification = currentVerification;
      }
      currentVerification = undefined;
      verificationDisposition = "invalidated";
    }
    currentSource = source;
    sourceGeneration += 1;
    notifyCurrentCheckEligibilityInvalidated();
    verificationMessage = undefined;
    updateVerificationStatus();
    renderDraftChoices();
    if (!applyingStoredSource) {
      queueDraftSave(source, sourceGeneration, null, "invalidated");
    }
  };

  function clearSaveTimer(): void {
    if (saveTimer === undefined) return;
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }

  function schedulePendingSave(): void {
    if (!store || saveState !== "ready" || !pendingSave) return;
    clearSaveTimer();
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      void flushPendingSave();
    }, DRAFT_SAVE_DELAY_MS);
  }

  async function flushPendingSave(): Promise<void> {
    if (saveInFlightPromise) {
      await saveInFlightPromise;
      return;
    }
    const activeStore = store;
    if (!activeStore || saveState !== "ready" || !pendingSave) {
      return;
    }
    clearSaveTimer();
    const submitted = pendingSave;
    pendingSave = undefined;
    const expectedRevision = draftRevision;
    let finishSave!: () => void;
    const saving = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    saveInFlightPromise = saving;
    saveInFlight = true;
    try {
      const outcome = await activeStore.saveDraft({
        courseId,
        courseRevision,
        blockId,
        exerciseRevision,
        source: submitted.source,
        expectedRevision,
        verification: submitted.verification,
      });
      if (outcome.status === "conflict") {
        saveState = "conflict";
        clearSaveTimer();
        pendingSave = undefined;
        activeDraftConflict = {
          expectedRevision,
          submitted: candidateFromPending(
            submitted,
            courseRevision,
            exerciseRevision,
          ),
        };
        draftChoiceMode = "active-conflict";
        choiceLoadError = undefined;
        choicesLoading = true;
        if (disposed) {
          await stageLatestConflictCandidate(activeDraftConflict);
        } else {
          setSaveStatus(
            saveStatus,
            "Draft conflict detected; local edits are kept and saving is paused.",
          );
          renderDraftChoices();
          void refreshStoredChoices();
        }
        return;
      }
      if (
        outcome.status !== "saved" ||
        !isNonnegativeInteger(outcome.revision) ||
        outcome.revision <= draftRevision
      ) {
        throw new Error("The browser store returned an invalid save result.");
      }

      draftRevision = outcome.revision;
      persistedSource = submitted.source;
      storedDraft = {
        courseId,
        courseRevision,
        blockId,
        exerciseRevision,
        source: submitted.source,
        revision: outcome.revision,
        alternatives: storedDraft?.alternatives ?? [],
        ...(submitted.verification
          ? { verification: submitted.verification }
          : {}),
      };
      storedAlternatives = indexedAlternatives(storedDraft.alternatives);
      if (
        !disposed &&
        !pendingSave &&
        submitted.sourceGeneration === sourceGeneration &&
        submitted.source === currentSource
      ) {
        setSaveStatus(saveStatus, "Saved in this browser.");
      }
    } catch (error) {
      saveState = "unavailable";
      pendingSave = undefined;
      clearSaveTimer();
      if (!disposed) {
        setSaveStatus(saveStatus, "Saving unavailable.", errorMessage(error));
        setBackupStatus(backupStatus, currentDraftRecoveryMessage());
      }
    } finally {
      saveInFlight = false;
      if (pendingSave && saveState === "ready") schedulePendingSave();
      if (saveInFlightPromise === saving) saveInFlightPromise = undefined;
      finishSave();
    }
  }

  function queueDraftSave(
    source: string,
    generation: number,
    verification: WorkbenchStoredVerification | null,
    disposition: VerificationDisposition,
  ): void {
    if (!store || saveState !== "ready") return;
    pendingSave = {
      source,
      sourceGeneration: generation,
      verification,
      verificationDisposition: disposition,
    };
    setSaveStatus(saveStatus, "Saving…");
    schedulePendingSave();
  }

  const editorContainer = document.createElement("div");
  const editor = createEditor(
    editorContainer,
    initialSource,
    `Source ${blockId}`,
    onSourceChange,
    options.enhancedEditor,
  );
  group.insertBefore(editorContainer, controls);

  function replaceEditorSource(
    source: string,
    origin: SourceReplacementOrigin,
  ): void {
    const wasApplyingStoredSource = applyingStoredSource;
    applyingStoredSource = origin === "stored";
    try {
      editor.replaceSource(source);
      const appliedSource = editor.getSource();
      if (currentSource !== appliedSource) onSourceChange(appliedSource);
    } finally {
      applyingStoredSource = wasApplyingStoredSource;
    }
  }

  function makeChoiceButton(
    label: string,
    action: () => void,
  ): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", action);
    return button;
  }

  function runChoiceAction(action: () => Promise<void>): void {
    if (choiceActionPromise) return;
    const pending = action();
    choiceActionPromise = pending;
    const clear = () => {
      if (choiceActionPromise === pending) choiceActionPromise = undefined;
    };
    void pending.then(clear, clear);
  }

  function currentDraftCandidate(): LocalDraftCandidate {
    return {
      source: currentSource,
      sourceGeneration,
      courseRevision,
      exerciseRevision,
      verification:
        verificationForExport(
          currentSource,
          sourceGeneration,
          currentVerification,
          exerciseRevision,
          checkRevision,
          executionKey,
        ) ?? null,
      verificationDisposition,
    };
  }

  function isCurrentReadyCandidate(candidate: LocalDraftCandidate): boolean {
    return (
      !disposed &&
      isCurrentMount() &&
      saveState === "ready" &&
      !choiceActionPromise &&
      !choiceActionPending &&
      !pendingSave &&
      !saveInFlightPromise &&
      sameLocalCandidate(candidate, currentDraftCandidate())
    );
  }

  function failReadyConfirmation(
    candidate: LocalDraftCandidate,
    error: unknown,
  ): boolean {
    if (!isCurrentReadyCandidate(candidate)) return false;
    saveState = "unavailable";
    pendingSave = undefined;
    clearSaveTimer();
    saveError = errorMessage(error);
    setSaveStatus(saveStatus, "Saving unavailable.", saveError);
    setBackupStatus(backupStatus, currentDraftRecoveryMessage());
    return true;
  }

  function activeConflictContainsSubmittedDraft(
    draft: WorkbenchStoredDraft | undefined,
  ): boolean {
    if (!activeDraftConflict || !draft) return false;
    const submitted = activeDraftConflict.submitted;
    const primaryMatches =
      draft.source !== null && sameCandidateDraft(draft, submitted);
    return (
      primaryMatches ||
      indexedAlternatives(draft.alternatives).some(
        ({ alternative }) =>
          alternative.expectedRevision ===
            activeDraftConflict?.expectedRevision &&
          sameCandidateDraft(alternative, submitted),
      )
    );
  }

  function draftContainsCandidate(
    draft: WorkbenchStoredDraft,
    candidate: LocalDraftCandidate,
  ): boolean {
    return storedCandidateStatus(draft, candidate) !== undefined;
  }

  function storedCandidateStatus(
    draft: WorkbenchStoredDraft,
    candidate: LocalDraftCandidate,
    alternatives = indexedAlternatives(draft.alternatives),
  ): "saved" | "recoverable" | undefined {
    if (draft.source !== null && sameCandidateDraft(draft, candidate)) {
      return "saved";
    }
    return alternatives.some(({ alternative }) =>
      sameCandidateDraft(alternative, candidate),
    )
      ? "recoverable"
      : undefined;
  }

  function findCandidateAlternative(
    draft: WorkbenchStoredDraft,
    candidate: LocalDraftCandidate,
    expectedRevision: number,
  ): IndexedStoredAlternative | undefined {
    return indexedAlternatives(draft.alternatives).find(
      ({ alternative }) =>
        alternative.expectedRevision === expectedRevision &&
        sameCandidateDraft(alternative, candidate),
    );
  }

  async function stageLatestConflictCandidate(
    conflict: ActiveDraftConflict,
  ): Promise<{
    candidate: LocalDraftCandidate;
    draft: WorkbenchStoredDraft;
    alternative: IndexedStoredAlternative;
  }> {
    return stageLatestCandidate(conflict.expectedRevision, (draft) =>
      activeConflictContainsSubmittedDraft(draft),
    );
  }

  async function stageLatestCandidate(
    expectedRevision: number,
    preservesSelection: (draft: WorkbenchStoredDraft) => boolean,
  ): Promise<{
    candidate: LocalDraftCandidate;
    draft: WorkbenchStoredDraft;
    alternative: IndexedStoredAlternative;
  }> {
    if (!store) throw new Error("Browser draft storage is unavailable.");
    let candidate = currentDraftCandidate();

    while (true) {
      const beforeSave = await store.loadDraft(courseId, blockId);
      if (!beforeSave || !isStoredDraft(beforeSave, courseId, blockId)) {
        throw new Error("The stored draft changed and must be refreshed.");
      }
      if (!preservesSelection(beforeSave)) {
        throw new Error("The selected draft is no longer stored.");
      }
      if (beforeSave.revision === expectedRevision) {
        throw new Error(
          "The conflict changed; refresh choices before resolving.",
        );
      }

      const outcome = await store.saveDraft({
        courseId,
        courseRevision: candidate.courseRevision,
        blockId,
        exerciseRevision: candidate.exerciseRevision,
        source: candidate.source,
        expectedRevision,
        verification: candidate.verification,
      });
      if (outcome.status !== "conflict") {
        throw new Error(
          "The local draft could not be staged without replacing saved data.",
        );
      }

      const draft = await store.loadDraft(courseId, blockId);
      if (!draft || !isStoredDraft(draft, courseId, blockId)) {
        throw new Error(
          "The staged draft could not be confirmed; refresh choices.",
        );
      }
      storedDraft = draft;
      storedAlternatives = indexedAlternatives(draft.alternatives);
      draftRevision = draft.revision;

      if (!preservesSelection(draft)) {
        throw new Error("The conflict changed while staging; refresh choices.");
      }
      const alternative = findCandidateAlternative(
        draft,
        candidate,
        expectedRevision,
      );
      if (!alternative) {
        throw new Error(
          "The latest local draft could not be confirmed; refresh choices.",
        );
      }

      const latest = currentDraftCandidate();
      if (!sameLocalCandidate(candidate, latest)) {
        candidate = latest;
        continue;
      }
      return { candidate, draft, alternative };
    }
  }

  async function stageLatestCandidateAsAlternative(
    baseRevision: number,
    preservesSelection: (draft: WorkbenchStoredDraft) => boolean,
  ): Promise<{
    candidate: LocalDraftCandidate;
    draft: WorkbenchStoredDraft;
    status: "saved" | "recoverable";
  }> {
    if (!store?.stageDraftAlternative) {
      throw new Error("The store cannot safely stage a draft alternative.");
    }
    let candidate = currentDraftCandidate();

    while (true) {
      await store.stageDraftAlternative({
        courseId,
        courseRevision: candidate.courseRevision,
        blockId,
        exerciseRevision: candidate.exerciseRevision,
        source: candidate.source,
        verification: candidate.verification,
        baseRevision,
      });
      const draft = await store.loadDraft(courseId, blockId);
      if (!draft || !isStoredDraft(draft, courseId, blockId)) {
        throw new Error(
          "The staged draft could not be confirmed; refresh choices.",
        );
      }
      if (!preservesSelection(draft)) {
        throw new Error("The selected draft is no longer stored.");
      }
      storedDraft = draft;
      storedAlternatives = indexedAlternatives(draft.alternatives);
      draftRevision = draft.revision;
      const status = storedCandidateStatus(draft, candidate);
      if (!status) {
        throw new Error("The latest local draft could not be confirmed.");
      }

      const latest = currentDraftCandidate();
      if (!sameLocalCandidate(candidate, latest)) {
        candidate = latest;
        continue;
      }
      return { candidate, draft, status };
    }
  }

  function renderDraftChoices(): void {
    draftChoices.replaceChildren();
    if (choicesLoading || choiceActionPending) {
      const status = document.createElement("p");
      status.textContent = choicesLoading
        ? "Loading draft choices…"
        : "Applying draft choice…";
      draftChoices.append(status);
      return;
    }

    if (choiceLoadError) {
      const status = document.createElement("p");
      status.textContent = choiceLoadError;
      draftChoices.append(status);
      draftChoices.append(
        makeChoiceButton("Refresh draft choices", () => {
          void refreshStoredChoices();
        }),
      );
      return;
    }

    if (draftChoiceMode === "active-conflict") {
      if (!activeConflictContainsSubmittedDraft(storedDraft)) {
        const status = document.createElement("p");
        status.textContent =
          "Your local source is still here, but the submitted draft is no longer available.";
        draftChoices.append(status);
        draftChoices.append(
          makeChoiceButton("Refresh draft choices", () => {
            void refreshStoredChoices();
          }),
        );
        return;
      }
      draftChoices.append(
        makeChoiceButton("Keep my draft", () => {
          runChoiceAction(keepActiveDraft);
        }),
      );
      if (storedDraft?.source !== null && storedDraft) {
        draftChoices.append(
          makeChoiceButton("Use saved draft", () => {
            runChoiceAction(useSavedDraft);
          }),
        );
      }
      return;
    }

    if (draftChoiceMode === "stale-resolution") {
      const status = document.createElement("p");
      status.textContent =
        "The stored draft changed. Your local source is preserved; refresh choices before resolving.";
      draftChoices.append(status);
      draftChoices.append(
        makeChoiceButton("Refresh draft choices", () => {
          void refreshStoredChoices();
        }),
      );
      return;
    }

    if (draftChoiceMode === "post-resolution-edit") {
      const status = document.createElement("p");
      status.textContent =
        "The selected draft and your newer edits are stored as recoverable choices.";
      draftChoices.append(status);
      if (storedDraft?.source !== null && storedDraft) {
        const selectedDraft = storedDraft;
        draftChoices.append(
          makeChoiceButton("Use saved draft", () => {
            applyStoredDraft(selectedDraft);
          }),
        );
      }
      for (const item of storedAlternatives) {
        draftChoices.append(
          makeChoiceButton(`Use stored alternative ${item.index + 1}`, () => {
            runChoiceAction(() => resolveStoredAlternative(item.index));
          }),
        );
      }
      return;
    }

    if (draftChoiceMode === "history" || draftChoiceMode === "conflict-only") {
      for (const item of storedAlternatives) {
        draftChoices.append(
          makeChoiceButton(`Use stored alternative ${item.index + 1}`, () => {
            runChoiceAction(() => resolveStoredAlternative(item.index));
          }),
        );
      }
      if (storedAlternatives.length > 0 && !store?.resolveDraft) {
        const status = document.createElement("p");
        status.textContent = "Stored draft choices are unavailable.";
        draftChoices.append(status);
      }
    }
  }

  function applyStoredDraft(draft: WorkbenchStoredDraft): void {
    departureGeneration += 1;
    clearSaveTimer();
    pendingSave = undefined;
    storedDraft = draft;
    storedAlternatives = indexedAlternatives(draft.alternatives);
    draftRevision = draft.revision;
    activeDraftConflict = undefined;
    alternativeStagingContext =
      draft.source === null ? { baseRevision: draft.revision } : undefined;
    verificationDisposition = "unchanged";
    choicesLoading = false;
    choiceActionPending = false;
    choiceLoadError = undefined;

    if (draft.source === null) {
      verificationDisposition = "unchanged";
      saveState = "conflict";
      draftChoiceMode = "conflict-only";
      setSaveStatus(
        saveStatus,
        "Draft conflict detected; choose a stored source before saving.",
      );
      renderDraftChoices();
      return;
    }

    saveState = "ready";
    draftChoiceMode = storedAlternatives.length > 0 ? "history" : undefined;
    persistedSource = draft.source;
    if (editor.getSource() !== draft.source || currentSource !== draft.source) {
      replaceEditorSource(draft.source, "stored");
      if (currentSource !== draft.source) {
        currentSource = draft.source;
        sourceGeneration += 1;
      }
    }
    verificationDisposition = "unchanged";
    const verification = normalizeVerificationEvidence(draft.verification);
    const submission = createCheckSubmission(draft.source, sourceGeneration);
    const latestVerdict = submission
      ? latestVerdicts.get(verificationIdentity(submission))
      : undefined;
    if (latestVerdict && submission) {
      verificationDisposition = latestVerdict.passed
        ? "checked"
        : "invalidated";
      currentVerification = latestVerdict.passed
        ? { verification: { ...latestVerdict, passed: true }, sourceGeneration }
        : undefined;
      if (currentVerification) lastSuccessfulVerification = currentVerification;
      verificationMessage = latestVerdict.passed
        ? undefined
        : "Check did not pass.";
    } else {
      currentVerification =
        submission &&
        draft.courseRevision === courseRevision &&
        draft.exerciseRevision === exerciseRevision &&
        verification &&
        matchesPassingSubmission(verification, submission)
          ? { verification, sourceGeneration }
          : undefined;
      lastSuccessfulVerification = currentVerification;
      verificationMessage = undefined;
    }
    updateVerificationStatus();
    if (latestVerdict) {
      queueDraftSave(
        draft.source,
        sourceGeneration,
        latestVerdict.passed ? { ...latestVerdict, passed: true } : null,
        latestVerdict.passed ? "checked" : "invalidated",
      );
    } else {
      setSaveStatus(saveStatus, "Saved in this browser.");
    }
    renderDraftChoices();
  }

  function resolvedDraft(
    current: WorkbenchStoredDraft,
    item: IndexedStoredAlternative,
    revision: number,
  ): WorkbenchStoredDraft {
    const alternatives = indexedAlternatives(current.alternatives)
      .filter((candidate) => candidate.index !== item.index)
      .map((candidate) => candidate.alternative);
    if (current.source !== null) {
      alternatives.push({
        source: current.source,
        courseRevision: current.courseRevision as number,
        exerciseRevision: current.exerciseRevision as number,
        expectedRevision: current.revision,
        ...(current.verification ? { verification: current.verification } : {}),
      });
    }
    return {
      courseId,
      blockId,
      courseRevision: item.alternative.courseRevision,
      exerciseRevision: item.alternative.exerciseRevision,
      source: item.alternative.source,
      revision,
      alternatives,
      ...(item.alternative.verification
        ? { verification: item.alternative.verification }
        : {}),
    };
  }

  function activeConflictChoiceFailed(error: unknown): void {
    if (!isCurrentMount()) return;
    choiceActionPending = false;
    saveState = "conflict";
    draftChoiceMode = "active-conflict";
    choiceLoadError =
      "Could not complete the draft choice. Your local source is preserved; refresh choices before trying again.";
    setSaveStatus(saveStatus, choiceLoadError, errorMessage(error));
    renderDraftChoices();
  }

  async function keepActiveDraft(): Promise<void> {
    if (!store?.resolveDraft || !activeDraftConflict || choiceActionPending) {
      return;
    }
    const conflict = activeDraftConflict;
    choiceActionPending = true;
    saveState = "resolving";
    clearSaveTimer();
    renderDraftChoices();
    setSaveStatus(saveStatus, "Keeping your latest draft…");

    let concurrentConflicts = 0;
    try {
      while (true) {
        const staged = await stageLatestConflictCandidate(conflict);
        if (!isCurrentMount()) return;

        const outcome = await store.resolveDraft({
          courseId,
          blockId,
          expectedRevision: staged.draft.revision,
          alternativeIndex: staged.alternative.index,
        });
        if (outcome.status === "conflict") {
          concurrentConflicts += 1;
          if (concurrentConflicts >= 3) {
            throw new Error("The stored draft kept changing while resolving.");
          }
          continue;
        }
        if (
          outcome.status !== "saved" ||
          !isNonnegativeInteger(outcome.revision) ||
          outcome.revision <= staged.draft.revision
        ) {
          throw new Error("The stored alternative could not be resolved.");
        }

        const nextDraft = resolvedDraft(
          staged.draft,
          staged.alternative,
          outcome.revision,
        );
        storedDraft = nextDraft;
        storedAlternatives = indexedAlternatives(nextDraft.alternatives);
        draftRevision = nextDraft.revision;
        if (!sameLocalCandidate(staged.candidate, currentDraftCandidate())) {
          if (!isCurrentMount()) {
            await stageLatestConflictCandidate(conflict);
            return;
          }
          continue;
        }
        if (!isCurrentMount()) return;
        applyStoredDraft(nextDraft);
        return;
      }
    } catch (error) {
      activeConflictChoiceFailed(error);
    }
  }

  async function resolveStoredAlternative(index: number): Promise<void> {
    if (!store?.resolveDraft || !storedDraft || choiceActionPending) return;
    if (saveInFlight || pendingSave) {
      setSaveStatus(
        saveStatus,
        "Wait for the current save to finish before choosing a draft.",
      );
      return;
    }
    const item = storedAlternatives.find(
      (candidate) => candidate.index === index,
    );
    if (!item) {
      draftChoiceMode = "stale-resolution";
      choiceLoadError = "That stored alternative is no longer available.";
      setSaveStatus(saveStatus, choiceLoadError);
      renderDraftChoices();
      return;
    }

    const generationAtStart = sourceGeneration;
    const expectedRevision = storedDraft.revision;
    const selectedCandidate: LocalDraftCandidate = {
      source: item.alternative.source,
      sourceGeneration: generationAtStart,
      courseRevision: item.alternative.courseRevision,
      exerciseRevision: item.alternative.exerciseRevision,
      verification: item.alternative.verification ?? null,
      verificationDisposition: item.alternative.verification
        ? "checked"
        : "unchanged",
    };
    alternativeStagingContext = {
      baseRevision: expectedRevision,
      preservedCandidate: selectedCandidate,
    };
    choiceActionPending = true;
    saveState = "resolving";
    clearSaveTimer();
    renderDraftChoices();
    setSaveStatus(saveStatus, "Resolving draft choice…");
    try {
      const outcome = await store.resolveDraft({
        courseId,
        blockId,
        expectedRevision,
        alternativeIndex: index,
      });
      if (
        outcome.status !== "saved" ||
        !isNonnegativeInteger(outcome.revision)
      ) {
        if (sourceGeneration !== generationAtStart) {
          try {
            await stageLatestCandidate(
              expectedRevision,
              (draft) => draft.revision !== expectedRevision,
            );
          } catch {
            // Keep the current source visible; the refresh action reports storage state.
          }
        }
        if (!isCurrentMount()) return;
        choiceActionPending = false;
        saveState = "conflict";
        draftChoiceMode = "stale-resolution";
        choiceLoadError =
          outcome.status === "conflict"
            ? "The stored draft changed while resolving; your source is preserved."
            : "The stored alternative is no longer available; your source is preserved.";
        setSaveStatus(saveStatus, choiceLoadError);
        renderDraftChoices();
        return;
      }

      const nextDraft = resolvedDraft(storedDraft, item, outcome.revision);
      if (sourceGeneration !== generationAtStart) {
        const staged = await stageLatestCandidate(expectedRevision, (draft) =>
          draftContainsCandidate(draft, selectedCandidate),
        );
        if (!isCurrentMount()) return;
        storedDraft = staged.draft;
        storedAlternatives = indexedAlternatives(staged.draft.alternatives);
        draftRevision = staged.draft.revision;
        activeDraftConflict = undefined;
        draftChoiceMode = "post-resolution-edit";
        saveState = "conflict";
        choiceActionPending = false;
        setSaveStatus(
          saveStatus,
          "The stored selection and your newer edits are recoverable.",
        );
        renderDraftChoices();
        return;
      }
      if (!isCurrentMount()) return;
      applyStoredDraft(nextDraft);
    } catch (error) {
      if (!isCurrentMount()) return;
      choiceActionPending = false;
      saveState = "conflict";
      draftChoiceMode = "stale-resolution";
      choiceLoadError =
        "Could not resolve the draft choice; your source is preserved.";
      setSaveStatus(saveStatus, choiceLoadError, errorMessage(error));
      renderDraftChoices();
    }
  }

  async function useSavedDraft(): Promise<void> {
    if (!store || !activeDraftConflict || choiceActionPending) return;
    const conflict = activeDraftConflict;
    choiceActionPending = true;
    saveState = "resolving";
    clearSaveTimer();
    renderDraftChoices();
    setSaveStatus(
      saveStatus,
      "Saving your local draft before loading the saved draft…",
    );
    try {
      const staged = await stageLatestConflictCandidate(conflict);
      if (!isCurrentMount()) return;
      const draft = staged.draft;
      if (
        draft.source === null ||
        !activeConflictContainsSubmittedDraft(draft)
      ) {
        throw new Error(
          "The stored draft changed while loading; refresh choices.",
        );
      }
      applyStoredDraft(draft);
    } catch (error) {
      activeConflictChoiceFailed(error);
    }
  }

  async function refreshStoredChoices(): Promise<void> {
    if (!store) return;
    clearSaveTimer();
    choicesLoading = true;
    choiceLoadError = undefined;
    renderDraftChoices();
    try {
      const draft = await store.loadDraft(courseId, blockId);
      if (!isCurrentMount()) return;
      if (!draft || !isStoredDraft(draft, courseId, blockId)) {
        throw new Error("The stored draft choices are invalid or missing.");
      }
      storedDraft = draft;
      storedAlternatives = indexedAlternatives(draft.alternatives);
      draftRevision = draft.revision;
      choicesLoading = false;
      if (activeDraftConflict) {
        draftChoiceMode = activeConflictContainsSubmittedDraft(draft)
          ? "active-conflict"
          : "stale-resolution";
        saveState = "conflict";
      } else if (draft.source === null) {
        draftChoiceMode = "conflict-only";
        alternativeStagingContext ??= { baseRevision: draft.revision };
        saveState = "conflict";
      } else {
        draftChoiceMode =
          storedAlternatives.length > 0 ? "history" : "stale-resolution";
        saveState = "conflict";
      }
      setSaveStatus(
        saveStatus,
        "Draft conflict detected; your local source is preserved.",
      );
      renderDraftChoices();
    } catch (error) {
      choicesLoading = false;
      choiceLoadError =
        "Could not load draft choices; your local source is preserved.";
      setSaveStatus(saveStatus, choiceLoadError, errorMessage(error));
      renderDraftChoices();
    }
  }

  renderDraftChoices();

  const exportButton = document.createElement("button");
  exportButton.type = "button";
  exportButton.textContent = "Export backup";
  exportButton.setAttribute("aria-label", `Export backup for ${blockId}`);
  exportButton.addEventListener("click", () => {
    const { current, recoveryDraft } = getBackupContribution();
    const retainedReveals = options.getGuidanceReveals?.() ?? [];
    void exportCurrentBackup(current, recoveryDraft, retainedReveals);
  });

  function getBackupContribution(): WorkbenchBackupContribution {
    const source = editor.getSource();
    const generation = sourceGeneration;
    const verification = verificationForExport(
      source,
      generation,
      currentVerification,
      exerciseRevision,
      checkRevision,
      executionKey,
    );
    return {
      current: {
        blockId,
        courseRevision,
        exerciseRevision,
        source,
        generation,
        verificationDisposition,
        verification,
      },
      recoveryDraft: storedDraft
        ? backupDraftFromStored(
            snapshotStoredDraft(storedDraft, storedAlternatives),
            courseRevision,
            exerciseRevision,
          )
        : undefined,
      fullCourseBackupSafe: saveState !== "unavailable",
    };
  }

  async function exportCurrentBackup(
    current: CurrentBackupDraftSnapshot,
    recoveryDraft: BackupDraft | undefined,
    retainedReveals: readonly BackupGuidanceReveal[],
  ): Promise<void> {
    exportButton.disabled = true;
    try {
      if (!store || saveState === "unavailable" || !store.exportCourseBackup) {
        throw new Error(
          saveError ?? "A complete course backup is unavailable.",
        );
      }
      const serialized = await store.exportCourseBackup(
        courseId,
        courseRevision,
      );
      const parsed = parseBackup(serialized, courseId, courseRevision);
      if (parsed.status !== "valid") {
        throw new Error(`The course backup was rejected: ${parsed.reason}.`);
      }
      const backup = overlayCurrentDraftBackup(
        parsed.backup,
        current,
        retainedReveals,
      );
      downloadBackup(serializeBackup(backup));
      setBackupStatus(backupStatus, "Course backup downloaded.");
    } catch (error) {
      try {
        const backup = serializeBackup(
          createCurrentDraftRecoveryBackup(
            courseId,
            courseRevision,
            current,
            recoveryDraft,
            retainedReveals,
          ),
        );
        downloadBackup(backup);
        setBackupStatus(
          backupStatus,
          "Current-draft recovery downloaded. It includes this block, known alternatives, and guidance revealed in this reader session.",
          errorMessage(error),
        );
      } catch (recoveryError) {
        setBackupStatus(
          backupStatus,
          "Backup could not be created.",
          `${errorMessage(error)} ${errorMessage(recoveryError)}`,
        );
      }
    } finally {
      exportButton.disabled = false;
    }
  }
  if (options.showBackupButton !== false) controls.append(exportButton);

  if (runtime.run) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Run";
    button.setAttribute("aria-label", `Run ${blockId}`);
    button.addEventListener("click", () => {
      const operation = beginOperation("Run");
      const source = editor.getSource();
      notifyOperationStart("Run", source);
      result.replaceChildren();
      result.textContent = "Running…";

      let pending: Promise<unknown>;
      try {
        pending = runtime.run!.call(runtime, { source });
      } catch (error) {
        if (isCurrentOperation(operation)) {
          const failure = runtimeFailure(error);
          renderResult(result, failure);
          notifyOperationComplete("Run", source, failure);
        }
        finishOperation(operation);
        return;
      }

      void pending.then(
        (value) => {
          if (isCurrentOperation(operation)) {
            const normalized = normalizeResult(value);
            renderResult(result, normalized);
            notifyOperationComplete("Run", source, normalized);
          }
          finishOperation(operation);
        },
        (error: unknown) => {
          if (isCurrentOperation(operation)) {
            const failure = runtimeFailure(error);
            renderResult(result, failure);
            notifyOperationComplete("Run", source, failure);
          }
          finishOperation(operation);
        },
      );
    });
    controls.append(button);
  }

  if (checkOperation && checkConfig) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Check";
    button.setAttribute("aria-label", `Check ${blockId}`);
    button.addEventListener("click", () => {
      const operation = beginOperation("Check");
      const submitted: CheckSubmission = {
        source: editor.getSource(),
        sourceGeneration,
        exerciseRevision,
        checkRevision: checkConfig.checkRevision,
        executionKey: checkConfig.executionKey,
      };
      notifyCurrentCheckEligibilityInvalidated();
      notifyOperationStart("Check", submitted.source);
      result.replaceChildren();
      result.textContent = "Checking…";
      verificationMessage = undefined;
      updateVerificationStatus();

      let pending: Promise<unknown>;
      try {
        pending = checkOperation.execute({
          source: submitted.source,
          exerciseRevision,
          checkRevision: checkConfig.checkRevision,
        });
      } catch (error) {
        if (isCurrentOperation(operation)) {
          const failure: RuntimeFailure = {
            kind: "service-error",
            details:
              error instanceof Error
                ? error.message
                : "The Check request failed.",
          };
          renderCheckResult(result, failure);
          notifyOperationComplete("Check", submitted.source, failure);
        }
        finishOperation(operation);
        return;
      }

      void pending.then(
        (value) => {
          if (!isCurrentOperation(operation)) {
            finishOperation(operation);
            return;
          }
          const checkResult = normalizeCheckResult(value);
          renderCheckResult(result, checkResult);
          notifyOperationComplete("Check", submitted.source, checkResult);
          if (checkResult.kind !== "success") {
            finishOperation(operation);
            return;
          }

          const verification = checkResult.verification;
          if (!verification) {
            verificationMessage =
              "Check result did not include explicit verification evidence.";
            updateVerificationStatus();
            finishOperation(operation);
            return;
          }
          if (!matchesSubmissionIdentity(verification, submitted)) {
            verificationMessage =
              "Check evidence did not match this submission.";
            updateVerificationStatus();
            finishOperation(operation);
            return;
          }

          latestVerdicts.set(verificationIdentity(submitted), verification);

          if (!verification.passed) {
            const isCurrentSubmission =
              submitted.sourceGeneration === sourceGeneration &&
              submitted.source === currentSource;
            if (isCurrentSubmission) {
              departureGeneration += 1;
              if (currentVerification && hasCurrentVerification()) {
                lastSuccessfulVerification = currentVerification;
              }
              currentVerification = undefined;
              verificationDisposition = "invalidated";
              queueDraftSave(
                submitted.source,
                submitted.sourceGeneration,
                null,
                "invalidated",
              );
              verificationMessage = "Check did not pass.";
            } else {
              verificationMessage = "An earlier submission did not pass.";
            }
            updateVerificationStatus();
            finishOperation(operation);
            return;
          }

          const verifiedSubmission = {
            verification,
            sourceGeneration: submitted.sourceGeneration,
          };
          lastSuccessfulVerification = verifiedSubmission;
          if (
            submitted.sourceGeneration === sourceGeneration &&
            submitted.source === currentSource
          ) {
            departureGeneration += 1;
            currentVerification = verifiedSubmission;
            verificationDisposition = "checked";
            queueDraftSave(
              submitted.source,
              submitted.sourceGeneration,
              {
                ...verification,
                passed: true,
              },
              "checked",
            );
            try {
              options.onCurrentSourceVerified?.();
            } catch {
              // Optional completion integrations cannot change the Check verdict.
            }
          }
          verificationMessage = undefined;
          updateVerificationStatus();
          finishOperation(operation);
        },
        (error: unknown) => {
          if (isCurrentOperation(operation)) {
            const failure: RuntimeFailure = {
              kind: "service-error",
              details:
                error instanceof Error
                  ? error.message
                  : "The Check request failed.",
            };
            renderCheckResult(result, failure);
            notifyOperationComplete("Check", submitted.source, failure);
          }
          finishOperation(operation);
        },
      );
    });
    controls.append(button);
  }

  if (runtime.format) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Format";
    button.setAttribute("aria-label", `Format ${blockId}`);
    button.addEventListener("click", () => {
      const operation = beginOperation("Format");
      const submittedSource = editor.getSource();
      result.replaceChildren();
      result.textContent = "Formatting…";

      let pending: Promise<unknown>;
      try {
        pending = runtime.format!.call(runtime, { source: submittedSource });
      } catch (error) {
        if (isCurrentOperation(operation)) showFormatFailure(result, error);
        finishOperation(operation);
        return;
      }

      void pending.then(
        (value) => {
          if (!isCurrentOperation(operation)) {
            finishOperation(operation);
            return;
          }
          const formatted = normalizeFormatResult(value);
          if (formatted.kind !== "success") {
            renderFormatFailure(result, formatted);
            finishOperation(operation);
            return;
          }

          if (editor.getSource() !== submittedSource) {
            renderStaleFormat(result);
            finishOperation(operation);
            return;
          }

          replaceEditorSource(formatted.source, "format");
          renderFormatSuccess(result, formatted);
          finishOperation(operation);
        },
        (error: unknown) => {
          if (isCurrentOperation(operation)) showFormatFailure(result, error);
          finishOperation(operation);
        },
      );
    });
    controls.append(button);
  }

  if (runtime.run || checkOperation || runtime.format) {
    controls.append(stopButton);
  }

  element.replaceChildren(group);
  async function prepareDepartureStatus(
    confirm: () => void,
  ): Promise<"saved" | "recoverable" | "unavailable"> {
    const confirmed = (status: "saved" | "recoverable") => {
      confirm();
      return status;
    };
    try {
      while (true) {
        if (disposed || !isCurrentMount() || !store) {
          return "unavailable";
        }
        if (choiceActionPromise) {
          await choiceActionPromise;
          continue;
        }
        if (choiceActionPending) return "unavailable";
        if (saveState === "conflict") {
          const conflict = activeDraftConflict;
          const context = alternativeStagingContext;
          let candidate: LocalDraftCandidate;
          let status: "saved" | "recoverable";
          if (store.stageDraftAlternative) {
            const baseRevision =
              conflict?.expectedRevision ?? context?.baseRevision;
            if (baseRevision === undefined) return "unavailable";
            const preservesSelection = conflict
              ? (draft: WorkbenchStoredDraft) =>
                  activeConflictContainsSubmittedDraft(draft)
              : context?.preservedCandidate
                ? (draft: WorkbenchStoredDraft) =>
                    draftContainsCandidate(draft, context.preservedCandidate!)
                : () => true;
            const staged = await stageLatestCandidateAsAlternative(
              baseRevision,
              preservesSelection,
            );
            candidate = staged.candidate;
            status = staged.status;
          } else if (conflict) {
            const staged = await stageLatestConflictCandidate(conflict);
            candidate = staged.candidate;
            status = "recoverable";
          } else if (context) {
            candidate = currentDraftCandidate();
            const draft = await store.loadDraft(courseId, blockId);
            if (
              disposed ||
              !isCurrentMount() ||
              !draft ||
              !isStoredDraft(draft, courseId, blockId)
            ) {
              return "unavailable";
            }
            if (choiceActionPromise || choiceActionPending) continue;
            const latest = currentDraftCandidate();
            if (
              !sameLocalCandidate(candidate, latest) ||
              (context.preservedCandidate &&
                !draftContainsCandidate(draft, context.preservedCandidate))
            ) {
              continue;
            }
            if (storedCandidateStatus(draft, candidate) !== "recoverable") {
              return "unavailable";
            }
            storedDraft = draft;
            storedAlternatives = indexedAlternatives(draft.alternatives);
            draftRevision = draft.revision;
            status = "recoverable";
          } else {
            return "unavailable";
          }
          if (disposed || !isCurrentMount()) return "unavailable";
          if (choiceActionPromise || choiceActionPending) continue;
          if (
            saveState !== "conflict" ||
            activeDraftConflict !== conflict ||
            alternativeStagingContext !== context
          ) {
            continue;
          }
          if (!sameLocalCandidate(candidate, currentDraftCandidate())) {
            continue;
          }
          choiceLoadError = undefined;
          choicesLoading = false;
          if (!conflict && context && !context.preservedCandidate) {
            draftChoiceMode =
              storedDraft?.source === null
                ? "conflict-only"
                : storedAlternatives.length > 0
                  ? "history"
                  : undefined;
          }
          setSaveStatus(
            saveStatus,
            "Draft conflict detected; local edits are kept and saving is paused.",
          );
          renderDraftChoices();
          return confirmed(status);
        }
        if (saveState !== "ready") return "unavailable";
        if (
          !pendingSave &&
          !saveInFlightPromise &&
          persistedSource === currentSource
        ) {
          const candidate = currentDraftCandidate();
          const baseRevision = draftRevision;
          let draft: WorkbenchStoredDraft | undefined;
          let confirmedRevision: number | undefined;
          let confirmedSource: string | null | undefined;
          let alternatives: IndexedStoredAlternative[] = [];
          let status: "saved" | "recoverable" | undefined;
          let canStageDraftAlternative = false;
          try {
            draft = (await store.loadDraft(courseId, blockId)) ?? undefined;
            if (disposed || !isCurrentMount()) return "unavailable";
            if (!isCurrentReadyCandidate(candidate)) continue;
            if (draft && !isStoredDraft(draft, courseId, blockId)) {
              throw new Error("The saved draft is invalid.");
            }
            if (draft) {
              confirmedRevision = draft.revision;
              confirmedSource = draft.source;
              alternatives = indexedAlternatives(draft.alternatives);
              status = storedCandidateStatus(draft, candidate, alternatives);
            }
            canStageDraftAlternative =
              typeof store.stageDraftAlternative === "function";
            if (!isCurrentReadyCandidate(candidate)) continue;
          } catch (error) {
            if (disposed || !isCurrentMount()) return "unavailable";
            if (!failReadyConfirmation(candidate, error)) continue;
            return "unavailable";
          }

          if (status === "saved" && draft) {
            storedDraft = draft;
            storedAlternatives = alternatives;
            draftRevision = confirmedRevision!;
            persistedSource = candidate.source;
            draftChoiceMode =
              storedAlternatives.length > 0 ? "history" : undefined;
            setSaveStatus(saveStatus, "Saved in this browser.");
            renderDraftChoices();
            return confirmed("saved");
          }

          if (!canStageDraftAlternative) {
            if (status !== "recoverable" || !draft) {
              if (
                !failReadyConfirmation(
                  candidate,
                  new Error(
                    "The stored draft does not match and cannot be safely preserved.",
                  ),
                )
              ) {
                continue;
              }
              return "unavailable";
            }
            saveState = "conflict";
            activeDraftConflict = undefined;
            alternativeStagingContext = { baseRevision };
            storedDraft = draft;
            storedAlternatives = alternatives;
            draftRevision = confirmedRevision!;
            draftChoiceMode =
              confirmedSource === null ? "conflict-only" : "history";
            setSaveStatus(
              saveStatus,
              "Draft conflict detected; local edits are kept and saving is paused.",
            );
            renderDraftChoices();
            return confirmed("recoverable");
          }

          const conflict: ActiveDraftConflict = {
            expectedRevision: baseRevision,
            submitted: candidate,
          };
          saveState = "conflict";
          activeDraftConflict = conflict;
          alternativeStagingContext = undefined;
          draftChoiceMode = "active-conflict";
          choiceLoadError = undefined;
          choicesLoading = true;
          storedDraft = draft;
          storedAlternatives = alternatives;
          if (draft) draftRevision = confirmedRevision!;
          clearSaveTimer();
          setSaveStatus(saveStatus, "Preserving your local draft…");
          renderDraftChoices();

          let staged: Awaited<
            ReturnType<typeof stageLatestCandidateAsAlternative>
          >;
          try {
            staged = await stageLatestCandidateAsAlternative(
              baseRevision,
              () => true,
            );
          } catch (error) {
            if (
              !disposed &&
              isCurrentMount() &&
              saveState === "conflict" &&
              activeDraftConflict === conflict
            ) {
              activeDraftConflict = undefined;
              alternativeStagingContext = { baseRevision };
              choicesLoading = false;
              choiceLoadError =
                "Could not confirm the local draft; it remains in the editor. Refresh choices or try again.";
              draftChoiceMode = "stale-resolution";
              setSaveStatus(saveStatus, choiceLoadError, errorMessage(error));
              renderDraftChoices();
            }
            throw error;
          }
          if (disposed || !isCurrentMount()) return "unavailable";
          if (choiceActionPromise) {
            choicesLoading = false;
            await choiceActionPromise;
            continue;
          }
          if (choiceActionPending) return "unavailable";
          if (
            saveState !== "conflict" ||
            activeDraftConflict !== conflict ||
            !sameLocalCandidate(staged.candidate, currentDraftCandidate())
          ) {
            choicesLoading = false;
            continue;
          }

          activeDraftConflict = {
            expectedRevision: baseRevision,
            submitted: staged.candidate,
          };
          choicesLoading = false;
          if (staged.status === "saved") {
            saveState = "ready";
            activeDraftConflict = undefined;
            persistedSource = staged.candidate.source;
            draftChoiceMode =
              storedAlternatives.length > 0 ? "history" : undefined;
            setSaveStatus(saveStatus, "Saved in this browser.");
            renderDraftChoices();
            return confirmed("saved");
          }
          draftChoiceMode = "active-conflict";
          setSaveStatus(
            saveStatus,
            "Draft conflict detected; local edits are kept and saving is paused.",
          );
          renderDraftChoices();
          return confirmed("recoverable");
        }
        if (!pendingSave && !saveInFlightPromise) {
          const candidate = currentDraftCandidate();
          queueDraftSave(
            candidate.source,
            candidate.sourceGeneration,
            candidate.verification,
            candidate.verificationDisposition,
          );
        }
        clearSaveTimer();
        await flushPendingSave();
      }
    } catch {
      return "unavailable";
    }
  }

  async function prepareDeparture() {
    let confirmedGeneration: number | undefined;
    const status = await prepareDepartureStatus(() => {
      confirmedGeneration = departureGeneration;
    });
    return {
      status,
      isCurrent: () =>
        status !== "unavailable" &&
        confirmedGeneration !== undefined &&
        confirmedGeneration === departureGeneration &&
        !disposed &&
        isCurrentMount(),
    };
  }

  const mountedWorkbench: MountedWorkbench = {
    initialDraftLoadFailed,
    getBackupContribution,
    prepareDeparture,
    dispose() {
      if (disposed) return;
      disposed = true;
      departureGeneration += 1;
      latestVerdicts.clear();
      clearSaveTimer();
      pendingOperations.clear();
      currentOperations.clear();
      editor.destroy();
      if (activeDraftConflict && !choiceActionPending) {
        void stageLatestConflictCandidate(activeDraftConflict).catch(() => {});
      }
      if (pendingSave && saveState === "ready") {
        void flushPendingSave();
      }
      if (ACTIVE_MOUNTS.get(element)?.token === token) {
        ACTIVE_MOUNTS.delete(element);
        element.replaceChildren();
      }
    },
  };
  ACTIVE_MOUNTS.set(element, { token, dispose: mountedWorkbench.dispose });
  return mountedWorkbench;
}

function createEditor(
  container: HTMLElement,
  initialSource: string,
  label: string,
  onSourceChange: (source: string) => void,
  enhancedEditor?: WorkbenchEditorFactory,
): Editor {
  try {
    if (enhancedEditor) {
      return enhancedEditor({
        container,
        initialSource,
        label,
        onSourceChange,
      });
    }
    const view = new EditorView({
      state: EditorState.create({
        doc: initialSource,
        extensions: [
          history(),
          keymap.of(historyKeymap),
          EditorView.contentAttributes.of({
            role: "textbox",
            "aria-label": label,
            "aria-multiline": "true",
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              onSourceChange(update.state.doc.toString());
            }
          }),
        ],
      }),
      parent: container,
    });
    return {
      getSource: () => view.state.doc.toString(),
      replaceSource: (source) => {
        view.dispatch({
          changes: {
            from: 0,
            to: view.state.doc.length,
            insert: source,
          },
        });
      },
      destroy: () => view.destroy(),
    };
  } catch {
    container.replaceChildren();
    const textarea = document.createElement("textarea");
    textarea.setAttribute("aria-label", label);
    textarea.spellcheck = false;
    textarea.value = initialSource;
    const onInput = () => onSourceChange(textarea.value);
    textarea.addEventListener("input", onInput);
    container.append(textarea);
    return {
      getSource: () => textarea.value,
      replaceSource: (source) => {
        textarea.value = source;
        onSourceChange(source);
      },
      destroy: () => {
        textarea.removeEventListener("input", onInput);
        textarea.remove();
      },
    };
  }
}

function normalizeResult(value: unknown): RuntimeResult {
  if (!isRecord(value) || typeof value.kind !== "string") {
    return {
      kind: "service-error",
      details: "Runtime returned an invalid result.",
    };
  }

  if (value.kind === "success") {
    if (typeof value.stdout !== "string") {
      return {
        kind: "service-error",
        details: "Runtime returned an invalid result.",
      };
    }
    return {
      kind: "success",
      stdout: value.stdout,
      ...(typeof value.details === "string" ? { details: value.details } : {}),
    };
  }

  if (!FAILURE_KINDS.has(value.kind as RuntimeFailureKind)) {
    return {
      kind: "service-error",
      details: "Runtime returned an invalid result.",
    };
  }

  return {
    kind: value.kind as RuntimeFailureKind,
    ...(typeof value.stdout === "string" ? { stdout: value.stdout } : {}),
    ...(typeof value.details === "string" ? { details: value.details } : {}),
  };
}

function normalizeFormatResult(value: unknown): FormatResult {
  if (!isRecord(value) || typeof value.kind !== "string") {
    return {
      kind: "service-error",
      details: "Runtime returned an invalid format result.",
    };
  }

  if (value.kind === "success") {
    if (typeof value.source !== "string") {
      return {
        kind: "service-error",
        details: "Runtime returned an invalid format result.",
      };
    }
    return {
      kind: "success",
      source: value.source,
      ...(typeof value.details === "string" ? { details: value.details } : {}),
    };
  }

  if (!FAILURE_KINDS.has(value.kind as RuntimeFailureKind)) {
    return {
      kind: "service-error",
      details: "Runtime returned an invalid format result.",
    };
  }

  return {
    kind: value.kind as RuntimeFailureKind,
    ...(typeof value.stdout === "string" ? { stdout: value.stdout } : {}),
    ...(typeof value.details === "string" ? { details: value.details } : {}),
  };
}

function normalizeCheckResult(value: unknown): CheckResult {
  if (!isRecord(value) || typeof value.kind !== "string") {
    return {
      kind: "service-error",
      details: "Runtime returned an invalid Check result.",
    };
  }

  if (value.kind === "success") {
    const verification = normalizeVerificationEvidence(value.verification);
    return {
      kind: "success",
      ...(typeof value.stdout === "string" ? { stdout: value.stdout } : {}),
      ...(typeof value.details === "string" ? { details: value.details } : {}),
      ...(verification ? { verification } : {}),
    };
  }

  if (!FAILURE_KINDS.has(value.kind as RuntimeFailureKind)) {
    return {
      kind: "service-error",
      details: "Runtime returned an invalid Check result.",
    };
  }

  return {
    kind: value.kind as RuntimeFailureKind,
    ...(typeof value.stdout === "string" ? { stdout: value.stdout } : {}),
    ...(typeof value.details === "string" ? { details: value.details } : {}),
  };
}

function normalizeVerificationEvidence(
  value: unknown,
): VerificationEvidence | undefined {
  if (
    !isRecord(value) ||
    typeof value.passed !== "boolean" ||
    typeof value.source !== "string" ||
    !isNonnegativeInteger(value.exerciseRevision) ||
    !isNonnegativeInteger(value.checkRevision) ||
    typeof value.executionKey !== "string" ||
    value.executionKey.length === 0 ||
    !Object.prototype.hasOwnProperty.call(value, "evidence") ||
    value.evidence === undefined ||
    value.evidence === null ||
    (typeof value.evidence === "string" && value.evidence.trim() === "")
  ) {
    return undefined;
  }
  const evidence = cloneJsonEvidence(value.evidence);
  if (evidence === undefined) return undefined;

  return {
    passed: value.passed,
    source: value.source,
    exerciseRevision: value.exerciseRevision,
    checkRevision: value.checkRevision,
    executionKey: value.executionKey,
    evidence,
  };
}

function cloneJsonEvidence(value: unknown): JsonValue | undefined {
  const activeContainers = new WeakSet<object>();
  const encoder = new TextEncoder();
  let nodeCount = 0;
  let textBytes = 0;
  const maxDepth = 64;
  const maxNodes = 100_000;
  const maxTextBytes = 8 * 1024 * 1024;

  const addText = (text: string): boolean => {
    if (text.length > maxTextBytes) return false;
    textBytes += encoder.encode(text).length;
    return textBytes <= maxTextBytes;
  };

  const clone = (candidate: unknown, depth: number): JsonValue | undefined => {
    if (depth > maxDepth || ++nodeCount > maxNodes) return undefined;
    if (candidate === null || typeof candidate === "boolean") return candidate;
    if (typeof candidate === "string") {
      return addText(candidate) ? candidate : undefined;
    }
    if (typeof candidate === "number") {
      return Number.isFinite(candidate) ? candidate : undefined;
    }
    if (typeof candidate !== "object" || activeContainers.has(candidate)) {
      return undefined;
    }

    activeContainers.add(candidate);
    try {
      if (Array.isArray(candidate)) {
        if (Object.getPrototypeOf(candidate) !== Array.prototype) {
          return undefined;
        }
        const keys = Reflect.ownKeys(candidate);
        if (
          keys.length !== candidate.length + 1 ||
          keys.some((key) => typeof key !== "string")
        ) {
          return undefined;
        }
        const items: JsonValue[] = [];
        for (let index = 0; index < candidate.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(
            candidate,
            String(index),
          );
          if (
            !descriptor ||
            !descriptor.enumerable ||
            !Object.prototype.hasOwnProperty.call(descriptor, "value")
          ) {
            return undefined;
          }
          const item = clone(descriptor.value, depth + 1);
          if (item === undefined) return undefined;
          items.push(item);
        }
        return items;
      }

      const prototype = Object.getPrototypeOf(candidate);
      if (prototype !== Object.prototype && prototype !== null) {
        return undefined;
      }
      const cloneRecord: { [key: string]: JsonValue } = {};
      for (const key of Reflect.ownKeys(candidate)) {
        if (
          typeof key !== "string" ||
          key === "__proto__" ||
          key === "constructor" ||
          key === "prototype" ||
          !addText(key)
        ) {
          return undefined;
        }
        const descriptor = Object.getOwnPropertyDescriptor(candidate, key);
        if (
          !descriptor ||
          !descriptor.enumerable ||
          !Object.prototype.hasOwnProperty.call(descriptor, "value")
        ) {
          return undefined;
        }
        const child = clone(descriptor.value, depth + 1);
        if (child === undefined) return undefined;
        Object.defineProperty(cloneRecord, key, {
          value: child,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return cloneRecord;
    } catch {
      return undefined;
    } finally {
      activeContainers.delete(candidate);
    }
  };

  return clone(value, 0);
}

function matchesPassingSubmission(
  verification: VerificationEvidence,
  submission: CheckSubmission,
): boolean {
  return (
    verification.passed === true &&
    matchesSubmissionIdentity(verification, submission)
  );
}

function matchesSubmissionIdentity(
  verification: VerificationEvidence,
  submission: CheckSubmission,
): boolean {
  return (
    verification.source === submission.source &&
    verification.exerciseRevision === submission.exerciseRevision &&
    verification.checkRevision === submission.checkRevision &&
    verification.executionKey === submission.executionKey
  );
}

function verificationIdentity(submission: CheckSubmission): string {
  return JSON.stringify([
    submission.source,
    submission.exerciseRevision,
    submission.checkRevision,
    submission.executionKey,
  ]);
}

function renderResult(container: HTMLElement, result: RuntimeResult): void {
  container.replaceChildren();
  const heading = document.createElement("p");
  heading.textContent =
    result.kind === "success" ? "Run succeeded" : result.kind;
  container.append(heading);

  const stdoutText = result.stdout;
  if (result.kind === "success" || typeof stdoutText === "string") {
    const stdout = document.createElement("pre");
    stdout.textContent = stdoutText ?? "";
    container.append(stdout);
  }

  if (result.details) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Details";
    const text = document.createElement("pre");
    text.textContent = result.details;
    details.append(summary, text);
    container.append(details);
  }
}

function renderCheckResult(container: HTMLElement, result: CheckResult): void {
  container.replaceChildren();
  const heading = document.createElement("p");
  heading.textContent =
    result.kind === "success"
      ? "Check completed."
      : `Check failed (${result.kind}).`;
  container.append(heading);

  if (typeof result.stdout === "string") {
    const stdout = document.createElement("pre");
    stdout.textContent = result.stdout;
    container.append(stdout);
  }
  appendDetails(container, result.details);
}

function runtimeFailure(error: unknown): RuntimeFailure {
  return {
    kind: "service-error",
    details:
      error instanceof Error ? error.message : "The runtime request failed.",
  };
}

function renderFormatSuccess(
  container: HTMLElement,
  result: Extract<FormatResult, { kind: "success" }>,
): void {
  container.replaceChildren();
  const status = document.createElement("p");
  status.textContent = "Source formatted.";
  container.append(status);
  appendDetails(container, result.details);
}

function renderStaleFormat(container: HTMLElement): void {
  container.replaceChildren();
  const status = document.createElement("p");
  status.textContent =
    "Format result was for an earlier source; current edits were kept.";
  container.append(status);
}

function renderFormatFailure(
  container: HTMLElement,
  failure: RuntimeFailure,
): void {
  container.replaceChildren();
  const status = document.createElement("p");
  status.textContent = `Format failed (${failure.kind}).`;
  container.append(status);
  if (typeof failure.stdout === "string") {
    const stdout = document.createElement("pre");
    stdout.textContent = failure.stdout;
    container.append(stdout);
  }
  appendDetails(container, failure.details);
}

function showFormatFailure(container: HTMLElement, error: unknown): void {
  renderFormatFailure(container, {
    kind: "service-error",
    details:
      error instanceof Error ? error.message : "The format request failed.",
  });
}

function appendDetails(
  container: HTMLElement,
  value: string | undefined,
): void {
  if (!value) return;
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = "Details";
  const text = document.createElement("pre");
  text.textContent = value;
  details.append(summary, text);
  container.append(details);
}

function setSaveStatus(
  container: HTMLElement,
  message: string,
  details?: string,
): void {
  container.replaceChildren();
  if (!message) return;
  const status = document.createElement("p");
  status.textContent = message;
  container.append(status);
  appendDetails(container, details);
}

function setBackupStatus(
  container: HTMLElement,
  message: string,
  details?: string,
): void {
  container.replaceChildren();
  if (!message) return;
  const status = document.createElement("p");
  status.textContent = message;
  container.append(status);
  appendDetails(container, details);
}

function currentDraftRecoveryMessage(): string {
  return "Current-draft recovery is limited to this block and known alternatives.";
}

function snapshotStoredDraft(
  draft: WorkbenchStoredDraft,
  alternatives: IndexedStoredAlternative[],
): WorkbenchStoredDraft {
  const verification = storedVerificationFor(
    draft.verification,
    draft.source,
    draft.exerciseRevision,
  );
  return {
    ...draft,
    alternatives: alternatives.map(({ alternative }) => ({
      ...alternative,
    })),
    ...(verification ? { verification } : { verification: null }),
  };
}

function candidateFromPending(
  pending: PendingDraftSave,
  courseRevision: number,
  exerciseRevision: number,
): LocalDraftCandidate {
  return {
    source: pending.source,
    sourceGeneration: pending.sourceGeneration,
    courseRevision,
    exerciseRevision,
    verification: pending.verification,
    verificationDisposition: pending.verificationDisposition,
  };
}

function sameLocalCandidate(
  left: LocalDraftCandidate,
  right: LocalDraftCandidate,
): boolean {
  return (
    left.source === right.source &&
    left.sourceGeneration === right.sourceGeneration &&
    left.courseRevision === right.courseRevision &&
    left.exerciseRevision === right.exerciseRevision &&
    left.verificationDisposition === right.verificationDisposition &&
    sameVerification(left.verification, right.verification)
  );
}

function sameCandidateDraft(
  draft: {
    source: string | null;
    courseRevision?: unknown;
    exerciseRevision?: unknown;
    verification?: WorkbenchStoredVerification | null;
  },
  candidate: LocalDraftCandidate,
): boolean {
  return (
    draft.source === candidate.source &&
    draft.courseRevision === candidate.courseRevision &&
    draft.exerciseRevision === candidate.exerciseRevision &&
    sameVerification(draft.verification, candidate.verification)
  );
}

function sameVerification(
  left: WorkbenchStoredVerification | null | undefined,
  right: WorkbenchStoredVerification | null | undefined,
): boolean {
  if (left == null || right == null) return left == null && right == null;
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
  return JSON.stringify(value) ?? "";
}

function verificationForExport(
  source: string,
  generation: number,
  current: VerifiedSubmission | undefined,
  exerciseRevision: number,
  checkRevision: number | undefined,
  executionKey: string | undefined,
): WorkbenchStoredVerification | undefined {
  if (
    checkRevision === undefined ||
    executionKey === undefined ||
    !current ||
    current.sourceGeneration !== generation
  ) {
    return undefined;
  }
  const verification = normalizeVerificationEvidence(current.verification);
  if (
    !verification ||
    verification.passed !== true ||
    verification.source !== source ||
    verification.exerciseRevision !== exerciseRevision ||
    verification.checkRevision !== checkRevision ||
    verification.executionKey !== executionKey
  ) {
    return undefined;
  }
  return { ...verification, passed: true };
}

function backupDraftFromStored(
  draft: WorkbenchStoredDraft,
  fallbackCourseRevision: number,
  fallbackExerciseRevision: number,
): BackupDraft {
  const courseRevision = isNonnegativeInteger(draft.courseRevision)
    ? draft.courseRevision
    : fallbackCourseRevision;
  const exerciseRevision = isNonnegativeInteger(draft.exerciseRevision)
    ? draft.exerciseRevision
    : fallbackExerciseRevision;
  const alternatives = indexedAlternatives(draft.alternatives).map(
    ({ alternative }) => alternative as BackupAlternative,
  );
  const verification = storedVerificationFor(
    draft.verification,
    draft.source,
    exerciseRevision,
  );
  if (draft.source === null) {
    if (alternatives.length === 0) {
      throw new Error("A conflict-only draft has no recoverable alternatives.");
    }
    return {
      blockId: draft.blockId,
      courseRevision,
      exerciseRevision,
      source: null,
      revision: 0,
      alternatives,
    };
  }
  return {
    blockId: draft.blockId,
    courseRevision,
    exerciseRevision,
    source: draft.source,
    revision: draft.revision,
    alternatives,
    ...(verification ? { verification } : {}),
  };
}

function storedVerificationFor(
  value: unknown,
  source: string | null,
  exerciseRevision: unknown,
): WorkbenchStoredVerification | undefined {
  if (source === null || !isNonnegativeInteger(exerciseRevision)) {
    return undefined;
  }
  const verification = normalizeVerificationEvidence(value);
  if (
    !verification ||
    verification.passed !== true ||
    verification.source !== source ||
    verification.exerciseRevision !== exerciseRevision
  ) {
    return undefined;
  }
  return { ...verification, passed: true };
}

function isStoredDraft(
  value: unknown,
  courseId: string,
  blockId: string,
): value is WorkbenchStoredDraft {
  if (!isRecord(value)) return false;
  const { source, revision, alternatives } = value;
  if (
    value.courseId !== courseId ||
    value.blockId !== blockId ||
    !isNonnegativeInteger(revision) ||
    !Array.isArray(alternatives) ||
    (typeof source !== "string" && source !== null)
  ) {
    return false;
  }
  return revision > 0
    ? source !== null
    : source === null && alternatives.length > 0;
}

function indexedAlternatives(values: unknown[]): IndexedStoredAlternative[] {
  const alternatives: IndexedStoredAlternative[] = [];
  for (const [index, value] of values.entries()) {
    if (
      !isRecord(value) ||
      typeof value.source !== "string" ||
      !isNonnegativeInteger(value.courseRevision) ||
      !isNonnegativeInteger(value.exerciseRevision) ||
      !isNonnegativeInteger(value.expectedRevision)
    ) {
      continue;
    }
    const verification = storedVerificationFor(
      value.verification,
      value.source,
      value.exerciseRevision,
    );
    alternatives.push({
      index,
      alternative: {
        source: value.source,
        courseRevision: value.courseRevision,
        exerciseRevision: value.exerciseRevision,
        expectedRevision: value.expectedRevision,
        ...(verification ? { verification } : {}),
      },
    });
  }
  return alternatives;
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Browser storage failed.";
}

function emptyWorkbench(): MountedWorkbench {
  return {
    initialDraftLoadFailed: false,
    prepareDeparture: async () => ({
      status: "unavailable",
      isCurrent: () => false,
    }),
    dispose() {},
  };
}

function downloadBackup(serialized: string): void {
  const blob = new Blob([serialized], {
    type: "application/json;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "tutorial-workbench-backup.json";
  link.style.display = "none";
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
