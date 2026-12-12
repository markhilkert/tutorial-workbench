import type { BackupDraft } from "../progress/backup.ts";
import type { BrowserStore, StoredDraft } from "../progress/browserStore.ts";
import type { WorkbenchBackupContribution } from "../workbench/types.ts";
import type { BuiltCourse, BuiltPredictionBlock } from "./manifest.ts";

interface ScratchpadView {
  dispose(): void;
  flush(): Promise<boolean>;
  getBackupContribution(): WorkbenchBackupContribution | undefined;
}

interface PredictionSnapshot {
  id: string;
  title: string;
  text: string;
}

export class PredictionScratchpads {
  private readonly values = new Map<string, string>();
  private readonly listeners = new Map<string, Set<(value: string) => void>>();
  private readonly byActivity = new Map<string, BuiltPredictionBlock[]>();
  private readonly readinessByPrediction = new Map<string, Promise<boolean>>();
  private readonly views: ScratchpadView[] = [];
  private readonly reminderDisposers = new Set<() => void>();

  constructor(
    private readonly course: BuiltCourse,
    private readonly store: BrowserStore | null,
  ) {
    for (const chapter of course.chapters) {
      for (const block of chapter.blocks) {
        if (block.kind !== "prediction" || !block.activity) continue;
        const associated = this.byActivity.get(block.activity) ?? [];
        associated.push(block);
        this.byActivity.set(block.activity, associated);
      }
    }
  }

  readPredictionsForChat(
    activityBlockId: string,
  ): Promise<PredictionSnapshot[] | null> {
    const predictions = this.byActivity.get(activityBlockId) ?? [];
    if (predictions.length === 0) return Promise.resolve([]);
    if (!this.store) return Promise.resolve(null);
    return Promise.all(
      predictions.map(
        (prediction) =>
          this.readinessByPrediction.get(prediction.id) ??
          Promise.resolve(false),
      ),
    ).then((ready) => {
      if (!ready.every(Boolean)) return null;
      return predictions.map(({ id, title }) => ({
        id,
        title,
        text: this.values.get(id) ?? "",
      }));
    });
  }

  renderBlock(
    main: HTMLElement,
    chapterId: string,
    block: BuiltPredictionBlock,
    generation: number,
    isCurrentRender: () => boolean,
    checkDraftReads: boolean,
    pendingMounts: Set<Promise<void>>,
    markLoadFailure: () => void,
  ): void {
    const store = this.store;
    const section = element("section", "prediction-block");
    section.id = block.id;
    const permalink = element("a", "block-permalink", "Link to block");
    permalink.href = `#${chapterId}/${block.id}`;
    permalink.setAttribute("aria-label", `Link to ${block.title}`);
    section.append(permalink, element("h3", "block-title", block.title));

    const prompt = element("div", "prediction-prompt");
    prompt.innerHTML = block.promptHtml;
    const label = element("label", "prediction-label", "Your prediction");
    const input = document.createElement("textarea");
    input.className = "prediction-input";
    input.id = `prediction-${block.id}`;
    input.rows = 4;
    input.setAttribute("aria-label", "Your prediction");
    label.htmlFor = input.id;
    const status = element("p", "prediction-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    const savedVersions = element("div", "prediction-saved-versions");
    section.append(prompt, label, input, status, savedVersions);
    main.append(section);

    let storedDraft: StoredDraft | null = null;
    let hasEdited = false;
    let loaded = store === null;
    let writeFailed = false;
    let blockedByConflict = false;
    let dirty = false;
    let generationNumber = 0;
    let saveInFlight: Promise<void> | undefined;
    let disposed = false;
    const inMemoryValue = this.values.get(block.id);
    hasEdited = inMemoryValue !== undefined && !checkDraftReads;
    input.value = inMemoryValue ?? "";

    const setStatus = (message: string) => {
      status.textContent = message;
    };

    const renderSavedVersions = () => {
      savedVersions.replaceChildren();
      const alternatives = storedDraft?.alternatives ?? [];
      if (alternatives.length === 0) {
        if (storedDraft?.source === null) {
          savedVersions.append(
            element(
              "p",
              "prediction-conflict-notice",
              "No prediction is selected. A saved alternative may still be available in a course backup.",
            ),
          );
        }
        return;
      }
      const details = element("details", "prediction-versions");
      details.append(
        element(
          "summary",
          "prediction-versions-summary",
          `Other saved versions (${alternatives.length})`,
        ),
      );
      const list = document.createElement("ol");
      alternatives.forEach((alternative, index) => {
        const item = document.createElement("li");
        item.append(
          element("pre", "prediction-version-text", alternative.source),
        );
        const choose = element(
          "button",
          "prediction-version-choice",
          `Use saved version ${index + 1}`,
        );
        choose.type = "button";
        choose.addEventListener("click", () => {
          void chooseSavedVersion(index, choose);
        });
        item.append(choose);
        list.append(item);
      });
      details.append(list);
      savedVersions.append(details);
    };

    const chooseSavedVersion = async (
      index: number,
      button: HTMLButtonElement,
    ): Promise<void> => {
      if (!store || !storedDraft) return;
      button.disabled = true;
      input.disabled = true;
      setStatus("Restoring the selected prediction…");
      try {
        const result = await store.resolveDraft({
          courseId: this.course.id,
          blockId: block.id,
          expectedRevision: storedDraft.revision,
          alternativeIndex: index,
        });
        if (result.status !== "saved") {
          setStatus(
            "Saved versions changed in another tab. Reload this reader to refresh them.",
          );
          return;
        }
        storedDraft = await store.loadDraft(this.course.id, block.id);
        if (!storedDraft) {
          input.value = "";
          this.setValue(block.id, "");
          setStatus("The selected prediction was removed.");
        } else if (storedDraft.source !== null) {
          input.value = storedDraft.source;
          this.setValue(block.id, storedDraft.source);
          setStatus("Saved prediction restored.");
        }
        hasEdited = false;
        dirty = false;
        blockedByConflict = false;
        writeFailed = false;
        renderSavedVersions();
      } catch (error) {
        setStatus(
          `Saved prediction could not be restored: ${errorMessage(error)}`,
        );
      } finally {
        input.disabled = false;
        button.disabled = false;
      }
    };

    const backupContribution = (): WorkbenchBackupContribution | undefined => {
      if (!hasEdited && !storedDraft) return undefined;
      const current = {
        blockId: block.id,
        courseRevision: this.course.revision,
        exerciseRevision: 0,
        source: input.value,
        generation: generationNumber,
        verificationDisposition: "invalidated" as const,
        verification: undefined,
      };
      return {
        current,
        recoveryDraft: storedDraft
          ? backupDraftFromStored(storedDraft)
          : undefined,
        fullCourseBackupSafe: store !== null,
      };
    };

    const flush = async (): Promise<boolean> => {
      if (!store) return !hasEdited;
      if (!loaded) return false;
      if (saveInFlight) {
        await saveInFlight;
        if (dirty && !blockedByConflict && !writeFailed) return flush();
        return !dirty && !writeFailed;
      }
      if (blockedByConflict || writeFailed || !dirty) return !dirty;
      const saving = (async () => {
        while (dirty && !blockedByConflict && !writeFailed) {
          dirty = false;
          const source = input.value;
          setStatus("Saving prediction…");
          try {
            const result = await store.saveDraft({
              courseId: this.course.id,
              courseRevision: this.course.revision,
              blockId: block.id,
              exerciseRevision: 0,
              source,
              expectedRevision: storedDraft?.revision ?? 0,
              verification: null,
            });
            if (result.status === "conflict") {
              const conflictedText = input.value;
              storedDraft = await store.loadDraft(this.course.id, block.id);
              if (conflictedText !== source && storedDraft) {
                await store.stageDraftAlternative({
                  courseId: this.course.id,
                  courseRevision: this.course.revision,
                  blockId: block.id,
                  exerciseRevision: 0,
                  source: conflictedText,
                  baseRevision: storedDraft.revision,
                  verification: null,
                });
                storedDraft = await store.loadDraft(this.course.id, block.id);
              }
              blockedByConflict = true;
              dirty = false;
              renderSavedVersions();
              setStatus(
                "Another tab changed this prediction. Your edit is kept as a saved alternative below.",
              );
              return;
            }
            storedDraft = {
              formatVersion: 1,
              courseId: this.course.id,
              courseRevision: this.course.revision,
              blockId: block.id,
              exerciseRevision: 0,
              source,
              revision: result.revision,
              alternatives: storedDraft?.alternatives ?? [],
            };
            renderSavedVersions();
            setStatus("Prediction saved in this browser.");
          } catch (error) {
            dirty = true;
            writeFailed = true;
            setStatus(`Prediction could not be saved: ${errorMessage(error)}`);
          }
        }
      })();
      saveInFlight = saving;
      try {
        await saving;
      } finally {
        if (saveInFlight === saving) saveInFlight = undefined;
        if (dirty && !blockedByConflict && !writeFailed) void flush();
      }
      return !dirty && !writeFailed;
    };

    input.addEventListener("input", () => {
      hasEdited = true;
      generationNumber += 1;
      dirty = true;
      writeFailed = false;
      this.setValue(block.id, input.value);
      if (blockedByConflict) {
        setStatus(
          "This edit is not saved yet because another tab changed the prediction. Choose a saved version or include this text in a course backup.",
        );
        return;
      }
      if (!store) {
        setStatus(
          "Browser storage is unavailable. Copy this text before leaving the reader.",
        );
        return;
      }
      if (loaded) void flush();
      else setStatus("Loading your saved prediction before saving this edit…");
    });

    this.views.push({
      dispose: () => {
        disposed = true;
        void flush();
      },
      flush,
      getBackupContribution: backupContribution,
    });

    if (!store) {
      setStatus(
        "Browser storage is unavailable. This optional prediction cannot be saved.",
      );
      return;
    }

    input.disabled = true;
    setStatus("Loading your saved prediction…");
    let loadedSuccessfully = true;
    const loading = store
      .loadDraft(this.course.id, block.id)
      .then((draft) => {
        if (disposed || !isCurrentRender()) return;
        storedDraft = draft;
        loaded = true;
        input.disabled = false;
        if (!hasEdited && (checkDraftReads || inMemoryValue === undefined)) {
          const source = draft?.source ?? "";
          input.value = source;
          this.setValue(block.id, source);
        }
        renderSavedVersions();
        if (draft?.source === null && draft.alternatives.length > 0) {
          setStatus(
            "Choose a saved prediction version below, or write a new guess.",
          );
        } else if (draft?.source !== null && draft?.source !== undefined) {
          setStatus("Prediction loaded from this browser.");
        } else {
          setStatus("This prediction is optional and is not graded.");
        }
        if (dirty) void flush();
      })
      .catch((error: unknown) => {
        if (disposed || !isCurrentRender()) return;
        loadedSuccessfully = false;
        loaded = true;
        input.disabled = false;
        if (checkDraftReads) markLoadFailure();
        setStatus(
          `Saved prediction could not be loaded: ${errorMessage(error)}`,
        );
        if (dirty) void flush();
      });
    this.readinessByPrediction.set(
      block.id,
      loading.then(() => loadedSuccessfully),
    );
    pendingMounts.add(loading);
    void loading.finally(() => pendingMounts.delete(loading));
  }

  renderReminders(
    section: HTMLElement,
    chapterId: string,
    activityBlockId: string,
  ): void {
    for (const prediction of this.byActivity.get(activityBlockId) ?? []) {
      const reminder = element("aside", "prediction-reminder");
      reminder.setAttribute("aria-label", `Prediction for ${activityBlockId}`);
      reminder.append(
        element(
          "p",
          "prediction-reminder-label",
          `Prediction: ${prediction.title}`,
        ),
      );
      const value = element("pre", "prediction-reminder-text");
      const empty = element(
        "p",
        "prediction-reminder-empty",
        "No prediction written yet.",
      );
      const edit = element("a", "prediction-edit-link", "Edit prediction");
      edit.href = `#${chapterId}/${prediction.id}`;
      reminder.append(value, empty, edit);
      const unsubscribe = this.subscribe(prediction.id, (source) => {
        value.textContent = source;
        value.hidden = source.length === 0;
        empty.hidden = source.length > 0;
      });
      this.reminderDisposers.add(unsubscribe);
      section.append(reminder);
    }
  }

  disposeViews(): void {
    for (const dispose of this.reminderDisposers) dispose();
    this.reminderDisposers.clear();
    for (const view of this.views) view.dispose();
    this.views.length = 0;
  }

  async flush(): Promise<boolean> {
    const results = await Promise.all(this.views.map((view) => view.flush()));
    return results.every(Boolean);
  }

  backupContributions(): WorkbenchBackupContribution[] {
    return this.views.flatMap((view) => {
      const contribution = view.getBackupContribution();
      return contribution ? [contribution] : [];
    });
  }

  private setValue(blockId: string, value: string): void {
    this.values.set(blockId, value);
    for (const listener of this.listeners.get(blockId) ?? []) listener(value);
  }

  private subscribe(
    blockId: string,
    listener: (value: string) => void,
  ): () => void {
    const listeners = this.listeners.get(blockId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(blockId, listeners);
    listener(this.values.get(blockId) ?? "");
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(blockId);
    };
  }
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function element<K extends keyof HTMLElementTagNameMap>(
  tagName: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tagName);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
