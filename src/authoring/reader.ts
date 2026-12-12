import {
  openBrowserStore,
  type BrowserStore,
} from "../progress/browserStore.ts";
import {
  MAX_BACKUP_BYTES,
  parseBackup,
  serializeBackup,
  type BackupGuidanceReveal,
} from "../progress/backup.ts";
import { mountWorkbench } from "../workbench/mountWorkbench.ts";
import type {
  WorkbenchOperationSnapshot,
  WorkbenchOperationStart,
} from "../workbench/types.ts";
import {
  createCourseDraftRecoveryBackup,
  overlayCurrentDraftBackups,
} from "../workbench/backupExport.ts";
import {
  GuidanceRevealProgress,
  type GuidanceRevealProgressStatus,
} from "./guidanceRevealProgress.ts";
import { departChapter } from "./navigation.ts";
import type {
  BrowserCourseModule,
  BrowserRuntimeModule,
  MountedBrowserModuleBlock,
} from "./modules.ts";
import type {
  BuiltExerciseGuidance,
  BuiltCourse,
  BuiltBlock,
  BuiltCheckpointBlock,
  BuiltModuleBlock,
  BuiltProseBlock,
} from "./manifest.ts";
import { validateBuiltCourse } from "./manifest.ts";
import type {
  CompanionCatalog,
  CompanionCatalogMetadata,
} from "./companionCatalog.ts";
import { PredictionScratchpads } from "./predictionScratchpads.ts";
import {
  buildLessonChatContext,
  isLessonChatOriginAvailable,
  lessonChatPreferenceKey,
  readLessonChatPreference,
  sendLessonChatQuestion,
  writeLessonChatPreference,
  type ChatStorage,
  type LessonActivitySnapshot,
  type LessonChatPreference,
  type LessonChatPrediction,
  type LessonChatTurn,
} from "./lessonChat.ts";

import { mountCompanionActions } from "./flashCompanions.ts";

interface ReaderOptions {
  modules: readonly BrowserRuntimeModule[];
  moduleAssets: readonly ModuleAssetNames[];
  standalone: boolean;
  chatServiceEnabled: boolean;
  flashCompanionsEnabled?: boolean;
  companionCatalog?: CompanionCatalog | CompanionCatalogMetadata;
}

interface LessonChatThreadState {
  contextSeed: LessonChatContextSeed | undefined;
  turns: LessonChatTurn[];
  draft: string;
  error: string;
  requestRevision: number;
  pending: boolean;
  controller: AbortController | undefined;
}

interface LessonChatContextSeed {
  activitySnapshots: ReadonlyMap<string, LessonActivitySnapshot>;
  usedChatBlockIds: ReadonlySet<string>;
}

interface LessonChatSubmissionSnapshot extends LessonActivitySnapshot {
  predictions: readonly LessonChatPrediction[] | null;
}

interface LessonChatPanelController {
  setEnabled(enabled: boolean): void;
  submissionCompleted(snapshot: LessonChatSubmissionSnapshot): void;
  dispose(): void;
}

interface LessonChatPanelOptions {
  course: BuiltCourse;
  chapterId: string;
  block: BuiltModuleBlock;
  host: HTMLElement;
  enabled(): boolean;
  activitySnapshots: Map<string, LessonChatSubmissionSnapshot>;
  usedChatBlockIds: Set<string>;
  describeResultForChat?: () => string;
  getThread(): LessonChatThreadState;
  setThread(thread: LessonChatThreadState): void;
}

interface LessonChatReaderState {
  enabled(): boolean;
  predictionScratchpads: PredictionScratchpads;
  activitySnapshots: Map<string, LessonChatSubmissionSnapshot>;
  usedChatBlockIds: Set<string>;
  threads: Map<string, LessonChatThreadState>;
  panels: Set<LessonChatPanelController>;
}

interface ModuleAssetNames {
  moduleId: string;
  outputNames: readonly string[];
}

interface StandaloneBootData {
  course: unknown;
  assets: Record<string, unknown>;
  notices: LicenseNotice[];
}

interface LicenseNotice {
  title: string;
  text: string;
}

interface ChapterSelection {
  chapter: BuiltCourse["chapters"][number];
  block: BuiltCourse["chapters"][number]["blocks"][number];
}

interface NavigationIntent {
  sequence: number;
  hash: string;
  fromHistory: boolean;
  leaveWithoutSaving: boolean;
}

interface ActiveBlockMount {
  workbench: Awaited<ReturnType<typeof mountWorkbench>>;
  moduleBlock: MountedBrowserModuleBlock;
}

interface GuidanceProgressView {
  dispose(): void;
}

const reader = document.querySelector<HTMLElement>("#reader");
const checkpointDownloadIdleMs = 60_000;

export async function startReader({
  modules,
  moduleAssets,
  standalone,
  chatServiceEnabled,
  flashCompanionsEnabled = false,
  companionCatalog,
}: ReaderOptions): Promise<void> {
  if (!reader) return;
  try {
    let course: BuiltCourse;
    let embeddedAssets: Record<string, unknown> | undefined;
    let embeddedNotices: LicenseNotice[] | undefined;
    if (standalone) {
      const bootElement =
        document.querySelector<HTMLScriptElement>("#reader-boot");
      if (!bootElement) throw new Error("Standalone course data is missing.");
      const boot = parseStandaloneBoot(bootElement.textContent ?? "");
      course = validateBuiltCourse(boot.course);
      embeddedAssets = boot.assets;
      embeddedNotices = boot.notices;
    } else {
      const response = await fetch("./course.json");
      if (!response.ok) throw new Error("Course request failed");
      course = validateBuiltCourse(await response.json());
    }
    await startCourseReader(
      course,
      modules,
      moduleAssets,
      standalone,
      chatServiceEnabled,
      flashCompanionsEnabled,
      companionCatalog,
      embeddedAssets,
      embeddedNotices,
    );
  } catch {
    reader.setAttribute("aria-busy", "false");
    reader.textContent = "Unable to load this course.";
  }
}

async function startCourseReader(
  course: BuiltCourse,
  modules: readonly BrowserRuntimeModule[],
  moduleAssets: readonly ModuleAssetNames[],
  standalone: boolean,
  chatServiceEnabled: boolean,
  flashCompanionsEnabled: boolean,
  companionCatalog: CompanionCatalog | CompanionCatalogMetadata | undefined,
  embeddedAssets: Record<string, unknown> | undefined,
  embeddedNotices: readonly LicenseNotice[] | undefined,
): Promise<void> {
  if (!reader) return;
  const chatOriginAvailable = isLessonChatOriginAvailable(
    chatServiceEnabled,
    location.protocol,
    location.hostname,
  );
  const chatStorage = chatOriginAvailable ? lessonChatStorage() : null;
  let chatPreference: LessonChatPreference = chatOriginAvailable
    ? readLessonChatPreference(chatStorage)
    : {
        enabled: false,
        available: false,
        message: chatServiceEnabled
          ? "Lesson chat is unavailable from a file. Open this course on its configured web origin to use it."
          : undefined,
      };
  let chatEnabled =
    chatOriginAvailable && chatPreference.available && chatPreference.enabled;
  document.title = course.title;
  reader.setAttribute("aria-busy", "false");
  reader.replaceChildren();

  const header = element("header", "reader-header");
  const headerRow = element("div", "reader-header-row");
  headerRow.append(element("h1", "course-title", course.title));
  const contentsButton = element("button", "contents-toggle", "Contents");
  contentsButton.type = "button";
  contentsButton.setAttribute("aria-expanded", "false");
  contentsButton.setAttribute("aria-controls", "chapter-navigation");
  const courseMenu = element("div", "course-menu");
  const courseMenuSummary = element("button", "course-menu-summary", "Course");
  courseMenuSummary.type = "button";
  courseMenuSummary.setAttribute("aria-expanded", "false");
  courseMenuSummary.setAttribute("aria-controls", "course-menu-panel");
  const courseMenuPanel = element("div", "course-menu-panel");
  courseMenuPanel.id = "course-menu-panel";
  courseMenuPanel.hidden = true;
  courseMenu.append(courseMenuSummary, courseMenuPanel);
  const backupButton = element(
    "button",
    "course-backup-button",
    "Back up course",
  );
  backupButton.type = "button";
  const settingsButton = element(
    "button",
    "course-settings-button",
    "Settings",
  );
  settingsButton.type = "button";
  settingsButton.hidden = !chatServiceEnabled;
  const licensesButton = element("button", "licenses-button", "Licenses");
  licensesButton.type = "button";
  courseMenuPanel.append(backupButton, settingsButton, licensesButton);
  const headerActions = element("div", "reader-actions");
  headerActions.append(contentsButton, courseMenu);
  headerRow.append(headerActions);
  const currentLocation = element("p", "reader-current-location");
  currentLocation.setAttribute("aria-live", "polite");
  header.append(headerRow, currentLocation);
  const licensesDialog = element("dialog", "licenses-dialog");
  licensesDialog.id = "licenses";
  licensesDialog.setAttribute("aria-labelledby", "licenses-dialog-title");
  const licensesDialogHeader = element("div", "licenses-dialog-header");
  const licensesHeading = element("h2", "licenses-dialog-title", "Licenses");
  licensesHeading.id = "licenses-dialog-title";
  const closeLicensesButton = element(
    "button",
    "close-licenses",
    "Close licenses",
  );
  closeLicensesButton.type = "button";
  const licensesContent = element("div", "licenses-content");
  licensesDialogHeader.append(licensesHeading, closeLicensesButton);
  licensesDialog.append(licensesDialogHeader, licensesContent);
  const chatSettingsDialog = element("dialog", "licenses-dialog");
  chatSettingsDialog.id = "lesson-chat-settings";
  chatSettingsDialog.setAttribute(
    "aria-labelledby",
    "lesson-chat-settings-title",
  );
  const chatSettingsHeader = element("div", "licenses-dialog-header");
  const chatSettingsTitle = element(
    "h2",
    "licenses-dialog-title",
    "Course settings",
  );
  chatSettingsTitle.id = "lesson-chat-settings-title";
  const closeChatSettingsButton = element(
    "button",
    "close-chat-settings",
    "Close settings",
  );
  closeChatSettingsButton.type = "button";
  chatSettingsHeader.append(chatSettingsTitle, closeChatSettingsButton);
  const chatSettingsContent = element("div", "chat-settings-content");
  const chatSettingsLabel = element("label", "chat-settings-toggle");
  const chatSettingsCheckbox = document.createElement("input");
  chatSettingsCheckbox.type = "checkbox";
  chatSettingsCheckbox.setAttribute("aria-label", "Enable lesson chat");
  chatSettingsCheckbox.checked = chatEnabled;
  chatSettingsLabel.append(chatSettingsCheckbox, " Enable lesson chat");
  const chatSettingsExplanation = element(
    "p",
    "chat-settings-explanation",
    "This setting applies to courses on this origin. Lesson chat sends a question only when you press Send.",
  );
  const chatSettingsStatus = element("p", "chat-settings-status");
  chatSettingsStatus.setAttribute("role", "status");
  chatSettingsStatus.setAttribute("aria-live", "polite");
  chatSettingsContent.append(
    chatSettingsLabel,
    chatSettingsExplanation,
    chatSettingsStatus,
  );
  chatSettingsDialog.append(chatSettingsHeader, chatSettingsContent);
  const layout = element("div", "reader-layout");
  const navigation = element("nav", "chapter-navigation");
  navigation.id = "chapter-navigation";
  navigation.setAttribute("aria-label", "Chapters");
  navigation.hidden = true;
  const closeContentsButton = element(
    "button",
    "close-contents",
    "Close contents",
  );
  closeContentsButton.type = "button";
  navigation.append(closeContentsButton);
  const chapterList = element("ol", "chapter-list");
  const main = element("main", "chapter-content");
  const departureNotice = element("section", "departure-notice");
  departureNotice.setAttribute("role", "alert");
  departureNotice.hidden = true;
  const storageNotice = element("section", "storage-notice");
  storageNotice.setAttribute("role", "alert");
  storageNotice.hidden = true;
  const backupStatus = element("p", "course-backup-status");
  backupStatus.setAttribute("role", "status");
  backupStatus.setAttribute("aria-live", "polite");
  backupStatus.hidden = true;
  layout.append(navigation, main);
  reader.append(
    header,
    storageNotice,
    backupStatus,
    layout,
    departureNotice,
    licensesDialog,
    chatSettingsDialog,
  );

  const chatPanels = new Set<LessonChatPanelController>();

  function updateChatSettingsStatus(): void {
    chatSettingsCheckbox.checked = chatEnabled;
    chatSettingsCheckbox.disabled = !chatPreference.available;
    chatSettingsStatus.textContent =
      chatPreference.message ??
      `Lesson chat is ${chatEnabled ? "on" : "off"} for courses on this origin.`;
  }

  function updateChatPanels(): void {
    for (const panel of chatPanels) panel.setEnabled(chatEnabled);
  }

  updateChatSettingsStatus();
  settingsButton.addEventListener("click", () => {
    setCourseMenuOpen(false);
    if (!chatSettingsDialog.open) chatSettingsDialog.showModal();
    chatSettingsCheckbox.focus();
  });
  closeChatSettingsButton.addEventListener("click", () =>
    chatSettingsDialog.close(),
  );
  chatSettingsDialog.addEventListener("close", () => settingsButton.focus());
  chatSettingsCheckbox.addEventListener("change", () => {
    chatPreference = writeLessonChatPreference(
      chatStorage,
      chatSettingsCheckbox.checked,
    );
    chatEnabled =
      chatOriginAvailable && chatPreference.available && chatPreference.enabled;
    updateChatSettingsStatus();
    updateChatPanels();
  });
  window.addEventListener("storage", (event) => {
    if (
      !chatOriginAvailable ||
      (event.key !== lessonChatPreferenceKey && event.key !== null)
    ) {
      return;
    }
    chatPreference = readLessonChatPreference(chatStorage);
    chatEnabled = chatPreference.available && chatPreference.enabled;
    updateChatSettingsStatus();
    updateChatPanels();
  });

  function setContentsOpen(open: boolean): void {
    navigation.hidden = !open;
    contentsButton.setAttribute("aria-expanded", String(open));
    if (open) closeContentsButton.focus();
    else contentsButton.focus();
  }

  function setCourseMenuOpen(open: boolean): void {
    courseMenuPanel.hidden = !open;
    courseMenuSummary.setAttribute("aria-expanded", String(open));
    if (open && !navigation.hidden) {
      navigation.hidden = true;
      contentsButton.setAttribute("aria-expanded", "false");
    }
  }

  courseMenuSummary.addEventListener("click", () => {
    setCourseMenuOpen(
      courseMenuSummary.getAttribute("aria-expanded") !== "true",
    );
  });
  contentsButton.addEventListener("click", () => {
    setCourseMenuOpen(false);
    setContentsOpen(navigation.hasAttribute("hidden"));
  });
  closeContentsButton.addEventListener("click", () => setContentsOpen(false));
  document.addEventListener("click", (event) => {
    if (
      !(event.target instanceof Node) ||
      licensesDialog.open ||
      licensesDialog.contains(event.target) ||
      chatSettingsDialog.open ||
      chatSettingsDialog.contains(event.target) ||
      courseMenuPanel.hidden ||
      courseMenu.contains(event.target)
    ) {
      return;
    }
    setCourseMenuOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (
      event.key !== "Escape" ||
      licensesDialog.open ||
      chatSettingsDialog.open
    )
      return;
    if (!courseMenuPanel.hidden) {
      setCourseMenuOpen(false);
      courseMenuSummary.focus();
    }
    if (!navigation.hidden) {
      event.preventDefault();
      setContentsOpen(false);
    }
  });

  let licensesPromise: Promise<LicenseNotice[]> | undefined;
  function loadLicenseNotices(): Promise<LicenseNotice[]> {
    if (standalone) return Promise.resolve([...(embeddedNotices ?? [])]);
    licensesPromise ??= fetch("./licenses.json").then(async (response) => {
      if (!response.ok) throw new Error("License notice request failed.");
      return parseLicenseNotices(await response.json());
    });
    return licensesPromise;
  }

  function renderLicenseNotices(notices: readonly LicenseNotice[]): void {
    licensesContent.replaceChildren();
    if (notices.length === 0) {
      licensesContent.append(
        element(
          "p",
          "license-empty",
          "No third-party license notices are required for this course build.",
        ),
      );
      return;
    }
    for (const notice of notices) {
      const section = element("section", "license-notice");
      section.append(element("h3", "license-notice-title", notice.title));
      section.append(element("pre", "license-notice-text", notice.text));
      licensesContent.append(section);
    }
  }

  function openLicenses(trigger: HTMLElement): void {
    licensesReturnFocus = trigger;
    if (!licensesDialog.open) licensesDialog.showModal();
    licensesContent.replaceChildren(element("p", "", "Loading notices…"));
    void loadLicenseNotices()
      .then(renderLicenseNotices)
      .catch((error: unknown) => {
        licensesContent.replaceChildren(
          element(
            "p",
            "license-error",
            `License notices could not be loaded: ${errorMessage(error)}`,
          ),
        );
      });
  }

  let licensesReturnFocus: HTMLElement | undefined;
  licensesButton.setAttribute("aria-haspopup", "dialog");
  licensesButton.setAttribute("aria-controls", "licenses");
  licensesButton.addEventListener("click", () => {
    setCourseMenuOpen(false);
    openLicenses(courseMenuSummary);
  });
  closeLicensesButton.addEventListener("click", () => licensesDialog.close());
  licensesDialog.addEventListener("close", () =>
    (licensesReturnFocus ?? licensesButton).focus(),
  );

  const requiredModuleIds = new Set(
    course.chapters.flatMap((chapter) =>
      chapter.blocks.flatMap((block) =>
        isBuiltModuleBlock(block) ? [block.moduleId] : [],
      ),
    ),
  );
  const availableModules = new Map<string, BrowserRuntimeModule>();
  for (const module of modules) {
    if (!requiredModuleIds.has(module.id)) continue;
    if (
      module.frameworkApiVersion !== course.frameworkApiVersion ||
      typeof module.version !== "string" ||
      module.version.trim() === ""
    ) {
      throw new Error(
        `Browser module "${module.id}" has an incompatible version.`,
      );
    }
    if (availableModules.has(module.id)) {
      throw new Error(`Duplicate browser module id "${module.id}".`);
    }
    availableModules.set(module.id, module);
  }
  for (const moduleId of requiredModuleIds) {
    if (!availableModules.has(moduleId)) {
      throw new Error(`Course module "${moduleId}" is unavailable.`);
    }
  }
  for (const chapter of course.chapters) {
    for (const block of chapter.blocks) {
      if (!isBuiltModuleBlock(block)) continue;
      const module = availableModules.get(block.moduleId);
      if (module?.version !== block.moduleVersion) {
        throw new Error(
          `Block "${block.id}" was built for module ${block.moduleId}@${block.moduleVersion}, but the selected browser module is ${module?.version ?? "unavailable"}.`,
        );
      }
    }
  }

  const courseModules = new Map<string, BrowserCourseModule>();
  const assetsByModule = new Map(
    moduleAssets.map(({ moduleId, outputNames }) => [
      moduleId,
      new Set(outputNames),
    ]),
  );
  for (const module of availableModules.values()) {
    const declaredAssets = assetsByModule.get(module.id);
    if (!declaredAssets) {
      throw new Error(
        `Browser module "${module.id}" has no asset declaration.`,
      );
    }
    courseModules.set(
      module.id,
      module.createCourse({
        courseId: course.id,
        revision: course.revision,
        loadAssetBytes: createAssetByteLoader(
          module.id,
          declaredAssets,
          standalone,
          embeddedAssets,
        ),
      }),
    );
  }

  let store: BrowserStore | null = null;
  let storageError: string | null = null;
  try {
    store = await openBrowserStore({
      databaseName: `tutorial-workbench-${course.id}`,
      onVersionChange: (newVersion) => {
        const updatedVersion =
          newVersion === null ? "" : ` to version ${newVersion}`;
        storageNotice.textContent = `Browser progress storage changed${updatedVersion} while this reader was open. Saving in this tab may no longer work. Keep editing and export a recovery backup; reload this reader after closing other tutorial tabs or updating it.`;
        storageNotice.hidden = false;
      },
    });
  } catch (error) {
    storageError = errorMessage(error);
  }

  let currentChapterId: string | undefined;
  let currentHash = location.hash;
  let renderGeneration = 0;
  let navigationRunning = false;
  let navigationSequence = 0;
  let pendingNavigation: NavigationIntent | undefined;
  let restoreGeneration = 0;
  let restoreReading = false;
  let restoreRaw: string | undefined;
  let restorePreview:
    Awaited<ReturnType<BrowserStore["previewCourseImport"]>> | undefined;
  let restoreApplying = false;
  let backupRunning = false;
  let restorePhase: "preserving" | "committing" | undefined;
  let restoreViewFailed = false;
  let currentRenderFailureCount = 0;
  let mounts: ActiveBlockMount[] = [];
  const pendingMounts = new Set<Promise<void>>();
  const predictionScratchpads = new PredictionScratchpads(course, store);
  const lessonChatState: LessonChatReaderState | undefined = chatOriginAvailable
    ? {
        enabled: () => chatEnabled,
        predictionScratchpads,
        activitySnapshots: new Map(),
        usedChatBlockIds: new Set(),
        threads: new Map(),
        panels: chatPanels,
      }
    : undefined;
  const guidanceProgressByIdentity = new Map<string, GuidanceRevealProgress>();
  const guidanceViewDisposers = new Set<() => void>();
  const moduleNotices = [...availableModules.values()].flatMap((module) =>
    (module.courseNotices ?? []).map((notice) => ({
      moduleId: module.id,
      notice,
    })),
  );
  const checkpointDownloads = new Map<
    string,
    { url: string; idleTimer: number }
  >();

  function checkpointDownloadUrl(block: BuiltCheckpointBlock): string {
    let cached = checkpointDownloads.get(block.id);
    if (!cached) {
      const encoded = atob(block.contentBase64);
      const bytes = Uint8Array.from(encoded, (character) =>
        character.charCodeAt(0),
      );
      cached = {
        url: URL.createObjectURL(
          new Blob([bytes], { type: "application/octet-stream" }),
        ),
        idleTimer: 0,
      };
      checkpointDownloads.set(block.id, cached);
    }

    window.clearTimeout(cached.idleTimer);
    cached.idleTimer = window.setTimeout(() => {
      if (checkpointDownloads.get(block.id) !== cached) return;
      checkpointDownloads.delete(block.id);
      URL.revokeObjectURL(cached.url);
    }, checkpointDownloadIdleMs);
    return cached.url;
  }

  function disposeCheckpointDownloads(): void {
    for (const cached of checkpointDownloads.values()) {
      window.clearTimeout(cached.idleTimer);
      URL.revokeObjectURL(cached.url);
    }
    checkpointDownloads.clear();
  }

  function guidanceProgressFor(
    blockId: string,
    guidance: BuiltExerciseGuidance,
  ): GuidanceRevealProgress {
    const identity = JSON.stringify([course.id, blockId, guidance.revision]);
    const existing = guidanceProgressByIdentity.get(identity);
    if (existing) return existing;
    const progress = new GuidanceRevealProgress({
      blockId,
      guidanceRevision: guidance.revision,
      persist: (reveal) => {
        if (!store) {
          return Promise.reject(new Error("Browser storage is unavailable."));
        }
        return store.revealGuidance({
          courseId: course.id,
          blockId,
          guidanceRevision: guidance.revision,
          ...reveal,
        });
      },
    });
    guidanceProgressByIdentity.set(identity, progress);
    return progress;
  }

  function retainedGuidanceReveals(): BackupGuidanceReveal[] {
    return [...guidanceProgressByIdentity.values()].flatMap((progress) => {
      const reveal = progress.status.reveal;
      return reveal ? [reveal] : [];
    });
  }

  function disposeGuidanceViews(): void {
    for (const dispose of guidanceViewDisposers) dispose();
    guidanceViewDisposers.clear();
  }

  const importSection = element("section", "course-backup");
  importSection.setAttribute("aria-label", "Course backup");
  const importLabel = document.createElement("label");
  importLabel.textContent = "Import course backup";
  const importInput = document.createElement("input");
  importInput.type = "file";
  importInput.accept = ".json,application/json";
  importInput.setAttribute("aria-label", "Import course backup file");
  importInput.disabled = store === null;
  importLabel.append(importInput);
  const importStatus = element("p", "course-backup-status");
  importStatus.setAttribute("role", "status");
  importStatus.setAttribute("aria-live", "polite");
  const importPreview = element("div", "course-backup-preview");
  importPreview.setAttribute("role", "region");
  importPreview.setAttribute("aria-label", "Backup preview");
  const applyImportButton = element(
    "button",
    "apply-course-backup",
    "Apply backup",
  );
  applyImportButton.type = "button";
  applyImportButton.hidden = true;
  const cancelImportButton = element(
    "button",
    "cancel-course-backup",
    "Cancel import",
  );
  cancelImportButton.type = "button";
  cancelImportButton.hidden = true;
  importSection.append(
    importLabel,
    importStatus,
    importPreview,
    applyImportButton,
    cancelImportButton,
  );
  const restoreDetails = element("details", "course-backup");
  const restoreSummary = element("summary", "", "Restore a course backup");
  restoreDetails.append(restoreSummary, importSection);
  courseMenuPanel.append(restoreDetails);
  if (storageError) {
    importStatus.textContent = `Backup restore is unavailable: ${storageError}`;
  }

  function clearImportState(message: string): void {
    restoreGeneration += 1;
    restoreReading = false;
    restoreRaw = undefined;
    restorePreview = undefined;
    importInput.value = "";
    importPreview.replaceChildren();
    applyImportButton.hidden = true;
    cancelImportButton.hidden = true;
    importStatus.textContent = message;
    updateImportControls();
  }

  function updateImportControls(): void {
    applyImportButton.disabled =
      restoreApplying ||
      backupRunning ||
      navigationRunning ||
      restoreViewFailed ||
      restorePreview?.status !== "ready";
    importInput.disabled =
      store === null || restorePhase === "committing" || restoreViewFailed;
    cancelImportButton.disabled =
      restorePhase === "committing" || restoreViewFailed;
    backupButton.disabled =
      navigationRunning || restoreApplying || backupRunning;
  }

  function renderImportPreview(
    preview: Extract<typeof restorePreview, { status: "ready" }>,
  ): void {
    importPreview.replaceChildren();
    const explanation = element(
      "p",
      "course-backup-explanation",
      "Incoming drafts become current where supplied. Different local drafts remain recoverable as alternatives. Guidance reveals are merged with local viewed content, and unknown IDs are preserved for later export.",
    );
    importPreview.append(explanation);
    const existingIds = new Set(preview.existingIds);
    const unknownIds = new Set(preview.unknownIds);
    const incoming = new Map(
      preview.incoming.map((record) => [record.blockId, record]),
    );
    const affectedIds = [
      ...new Set([
        ...preview.existingIds,
        ...preview.additions,
        ...preview.unknownIds,
      ]),
    ];
    const list = document.createElement("ul");
    for (const id of affectedIds) {
      const record = incoming.get(id);
      const effects = [
        existingIds.has(id) ? "existing local record" : "new record",
        ...(record && !record.hasPrimarySource && record.alternativeCount > 0
          ? [
              `${record.alternativeCount} recoverable alternative${record.alternativeCount === 1 ? "" : "s"}; no incoming source selected`,
            ]
          : record && record.alternativeCount > 0
            ? [
                `${record.alternativeCount} incoming alternative${record.alternativeCount === 1 ? "" : "s"} remain recoverable`,
              ]
            : record && !record.hasPrimarySource
              ? ["no incoming primary source"]
              : []),
        ...(unknownIds.has(id)
          ? ["unknown to this course; kept for export"]
          : []),
      ];
      list.append(
        element("li", "course-backup-id", `${id} — ${effects.join("; ")}`),
      );
    }
    importPreview.append(
      element("h3", "course-backup-list-title", "Affected records"),
      list,
    );
    if (preview.incomingGuidance.length > 0) {
      const guidanceList = document.createElement("ul");
      for (const reveal of preview.incomingGuidance) {
        const effects = [
          ...(reveal.hintIds.length > 0
            ? [`merge viewed hints: ${reveal.hintIds.join(", ")}`]
            : []),
          ...(reveal.solutionViewed ? ["mark solution as viewed"] : []),
          "keep existing local guidance",
          ...(reveal.unknownToCourse
            ? ["unknown exercise; kept for export"]
            : []),
        ];
        guidanceList.append(
          element(
            "li",
            "course-backup-guidance",
            `${reveal.blockId} — guidance revision ${reveal.guidanceRevision}: ${effects.join("; ")}`,
          ),
        );
      }
      importPreview.append(
        element(
          "h3",
          "course-backup-guidance-title",
          "Guidance reveal effects",
        ),
        guidanceList,
      );
    }
  }

  function rejectionMessage(reason: string): string {
    switch (reason) {
      case "wrong-course":
        return "This backup belongs to a different course.";
      case "wrong-revision":
        return "This backup uses a different course revision.";
      case "newer-schema":
        return "This backup uses a newer format. Update the reader before restoring it.";
      case "oversized":
        return "This backup exceeds the 8 MiB size limit.";
      default:
        return "This file is not a valid course backup.";
    }
  }

  importInput.addEventListener("change", () => {
    const file = importInput.files?.[0];
    if (!file) return;
    setCourseMenuOpen(true);
    restoreDetails.open = true;
    const generation = ++restoreGeneration;
    restoreReading = true;
    restoreRaw = undefined;
    restorePreview = undefined;
    importPreview.replaceChildren();
    applyImportButton.hidden = true;
    cancelImportButton.hidden = false;
    if (file.size > MAX_BACKUP_BYTES) {
      restoreReading = false;
      importStatus.textContent = rejectionMessage("oversized");
      updateImportControls();
      return;
    }
    if (!store) {
      restoreReading = false;
      importStatus.textContent =
        "Backup restore is unavailable because browser progress storage could not be opened.";
      updateImportControls();
      return;
    }
    importStatus.textContent = "Reading and checking backup…";
    updateImportControls();
    void file
      .text()
      .then(async (raw) => {
        if (generation !== restoreGeneration) return;
        restoreRaw = raw;
        restoreReading = false;
        const preview = await store!.previewCourseImport(raw, {
          courseId: course.id,
          courseRevision: course.revision,
          knownBlockIds: course.chapters.flatMap((chapter) =>
            chapter.blocks.map((block) => block.id),
          ),
        });
        if (generation !== restoreGeneration) return;
        if (preview.status !== "ready") {
          restoreRaw = undefined;
          importStatus.textContent = rejectionMessage(preview.reason);
          updateImportControls();
          return;
        }
        restorePreview = preview;
        renderImportPreview(preview);
        applyImportButton.hidden = false;
        importStatus.textContent =
          "Review the draft and guidance effects before applying the backup.";
        updateImportControls();
      })
      .catch((error: unknown) => {
        if (generation !== restoreGeneration) return;
        restoreReading = false;
        restoreRaw = undefined;
        restorePreview = undefined;
        importStatus.textContent = `Could not read this backup: ${errorMessage(error)}`;
        updateImportControls();
      });
  });
  cancelImportButton.addEventListener("click", () => {
    if (restorePhase === "preserving") {
      clearImportState(
        "Backup restore cancelled. The current editor work remains mounted.",
      );
      updateImportControls();
      return;
    }
    clearImportState(
      "Backup import cancelled. Your current progress is unchanged.",
    );
    updateImportControls();
  });

  async function preserveCurrentMounts(
    generation: number,
  ): Promise<"ready" | "unavailable" | "cancelled"> {
    await settlePendingMounts();
    if (generation !== restoreGeneration) return "cancelled";
    if (!(await predictionScratchpads.flush())) return "unavailable";
    while (true) {
      const currentMounts = [...mounts];
      const receipts = await Promise.all(
        currentMounts.map(({ workbench }) => workbench.prepareDeparture()),
      );
      if (generation !== restoreGeneration) return "cancelled";
      if (
        currentMounts.length !== mounts.length ||
        currentMounts.some((mounted, index) => mounts[index] !== mounted)
      ) {
        return "cancelled";
      }
      if (receipts.some((receipt) => receipt.status === "unavailable")) {
        return "unavailable";
      }
      if (receipts.every((receipt) => receipt.isCurrent())) return "ready";
    }
  }

  async function remountCurrentChapter(): Promise<boolean> {
    const scrollToSelection = Boolean(currentHash);
    const hash = currentHash || currentDisplayedHash(course, currentChapterId);
    const selection = selectedLocation(hash);
    if (!selection) return false;
    renderChapter(selection, true, scrollToSelection);
    if (!scrollToSelection) window.scrollTo(0, 0);
    await settlePendingMounts();
    return currentRenderFailureCount === 0;
  }

  function showReloadAction(message: string): void {
    importPreview.replaceChildren();
    const reload = element("button", "reload-reader", "Reload reader");
    reload.type = "button";
    reload.addEventListener("click", () => location.reload());
    restoreViewFailed = true;
    restoreGeneration += 1;
    restoreReading = false;
    restoreRaw = undefined;
    restorePreview = undefined;
    importInput.value = "";
    applyImportButton.hidden = true;
    cancelImportButton.hidden = true;
    importPreview.append(
      element("p", "course-backup-reload-message", message),
      reload,
    );
    updateImportControls();
  }

  function currentBackupContributions() {
    const editors = mounts.flatMap(({ workbench }) => {
      const contribution = workbench.getBackupContribution?.();
      return contribution ? [contribution] : [];
    });
    return [...editors, ...predictionScratchpads.backupContributions()];
  }

  async function backupCourse(): Promise<void> {
    if (backupRunning) return;
    backupRunning = true;
    backupStatus.hidden = false;
    backupStatus.textContent = "Preparing course backup…";
    updateImportControls();
    try {
      await settlePendingMounts();
      await predictionScratchpads.flush();
      const activeStore = store;
      if (!activeStore?.exportCourseBackup) {
        throw new Error(
          storageError ?? "Browser progress storage is unavailable.",
        );
      }
      const serialized = await activeStore.exportCourseBackup(
        course.id,
        course.revision,
      );
      const parsed = parseBackup(serialized, course.id, course.revision);
      if (parsed.status !== "valid") {
        throw new Error(`The course backup was rejected: ${parsed.reason}.`);
      }
      const contributions = currentBackupContributions();
      if (
        contributions.some(({ fullCourseBackupSafe }) => !fullCourseBackupSafe)
      ) {
        throw new Error(
          "At least one open editor could not confirm its saved draft.",
        );
      }
      const reveals = retainedGuidanceReveals();
      const backup = overlayCurrentDraftBackups(
        parsed.backup,
        contributions,
        reveals,
      );
      downloadCourseBackup(serializeBackup(backup));
      const openDrafts =
        contributions.length === 0
          ? ""
          : ` It includes ${contributions.length} open editor draft${contributions.length === 1 ? "" : "s"}.`;
      backupStatus.textContent = `Course backup downloaded with all saved course records and guidance viewed in this reader.${openDrafts}`;
      backupStatus.title = "Complete course backup";
    } catch (error) {
      try {
        const contributions = currentBackupContributions();
        const reveals = retainedGuidanceReveals();
        if (contributions.length === 0 && reveals.length === 0) {
          throw new Error(
            "No open editor drafts or viewed guidance are available to recover.",
          );
        }
        const backup = serializeBackup(
          createCourseDraftRecoveryBackup(
            course.id,
            course.revision,
            contributions,
            reveals,
          ),
        );
        downloadCourseBackup(backup);
        const draftScope =
          contributions.length === 0
            ? "no open editor drafts"
            : `${contributions.length} open editor draft${contributions.length === 1 ? "" : "s"} and their known alternatives`;
        const guidanceScope =
          reveals.length === 0 ? "" : " plus guidance revealed in this reader";
        backupStatus.textContent = `Recovery backup downloaded. It includes ${draftScope}${guidanceScope}. Other saved course work may be missing.`;
        backupStatus.title = errorMessage(error);
      } catch (recoveryError) {
        backupStatus.textContent = `Course backup unavailable. ${errorMessage(recoveryError)}`;
        backupStatus.title = errorMessage(error);
      }
    } finally {
      backupRunning = false;
      updateImportControls();
      if (!navigationRunning && pendingNavigation) {
        const request = pendingNavigation;
        pendingNavigation = undefined;
        void requestNavigation(
          request.hash,
          request.fromHistory,
          request.leaveWithoutSaving,
        );
      }
    }
  }

  backupButton.addEventListener("click", () => {
    setCourseMenuOpen(false);
    courseMenuSummary.focus();
    void backupCourse();
  });

  async function applyCourseBackup(): Promise<void> {
    const activeStore = store;
    const preview = restorePreview;
    const raw = restoreRaw;
    if (
      restoreApplying ||
      navigationRunning ||
      !activeStore ||
      !raw ||
      preview?.status !== "ready"
    ) {
      return;
    }

    const generation = restoreGeneration;
    restoreApplying = true;
    restorePhase = "preserving";
    applyImportButton.textContent = "Saving current work…";
    importStatus.textContent = "Saving current drafts before restore…";
    reader?.setAttribute("aria-busy", "true");
    updateImportControls();
    let chapterLocked = false;
    let mountsDisposed = false;
    let importCommitted = false;
    try {
      const preservation = await preserveCurrentMounts(generation);
      if (preservation === "cancelled" || generation !== restoreGeneration) {
        return;
      }
      if (preservation === "unavailable") {
        importStatus.textContent =
          "Current work could not be confirmed as saved or recoverable. The backup was not applied. Keep editing or export affected drafts.";
        return;
      }

      layout.inert = true;
      layout.setAttribute("aria-busy", "true");
      chapterLocked = true;
      const previousMounts = [...mounts];
      disposeMounts(previousMounts);
      mounts = [];
      mountsDisposed = true;

      restorePhase = "committing";
      applyImportButton.textContent = "Applying backup…";
      importStatus.textContent = "Applying the reviewed backup…";
      updateImportControls();
      const result = await activeStore.applyCourseImport(preview);
      if (result.status === "applied") {
        importCommitted = true;
        const refreshed = await remountCurrentChapter();
        if (!refreshed) {
          restoreRaw = undefined;
          restorePreview = undefined;
          applyImportButton.hidden = true;
          cancelImportButton.hidden = true;
          importInput.disabled = true;
          importStatus.textContent =
            "The backup was saved, but the chapter view could not refresh. Reload to continue; the imported drafts remain saved.";
          showReloadAction(importStatus.textContent);
          return;
        }
        clearImportState(
          "Backup restored. Imported drafts and merged guidance are available in the reader; no code was run.",
        );
        return;
      }

      if (result.status === "stale-preview") {
        const refreshedPreview = await activeStore.previewCourseImport(raw, {
          courseId: course.id,
          courseRevision: course.revision,
          knownBlockIds: course.chapters.flatMap((chapter) =>
            chapter.blocks.map((block) => block.id),
          ),
        });
        if (generation !== restoreGeneration) return;
        if (refreshedPreview.status === "ready") {
          restorePreview = refreshedPreview;
          renderImportPreview(refreshedPreview);
          applyImportButton.hidden = false;
          importStatus.textContent =
            "Current work was preserved, but progress changed after preview. Review the updated effects and apply again.";
        } else {
          restorePreview = undefined;
          applyImportButton.hidden = true;
          importStatus.textContent = `The preview became stale and could not be refreshed: ${rejectionMessage(refreshedPreview.reason)}`;
        }
      } else {
        importStatus.textContent =
          "The backup preview is no longer valid. No imported progress was applied; select the file again.";
        restorePreview = undefined;
        applyImportButton.hidden = true;
      }
      const refreshed = await remountCurrentChapter();
      if (!refreshed) {
        importStatus.textContent =
          "Import was not applied. Current progress is saved, but the chapter view could not refresh. Reload to continue.";
        showReloadAction(importStatus.textContent);
      }
    } catch (error) {
      if (importCommitted) {
        importStatus.textContent = `The backup was saved, but the chapter view failed to refresh: ${errorMessage(error)}. Reload to continue.`;
        showReloadAction(importStatus.textContent);
      } else if (mountsDisposed) {
        const refreshed = await remountCurrentChapter().catch(() => false);
        importStatus.textContent = refreshed
          ? `The backup was not applied: ${errorMessage(error)}. Your current drafts remain available.`
          : `The backup was not applied: ${errorMessage(error)}. Current drafts were preserved, but the reader could not refresh; reload to continue.`;
        if (!refreshed) showReloadAction(importStatus.textContent);
      } else {
        importStatus.textContent = `The backup was not applied: ${errorMessage(error)}. Your current editor work remains available.`;
      }
    } finally {
      if (chapterLocked) {
        layout.inert = false;
        layout.removeAttribute("aria-busy");
      }
      restoreApplying = false;
      restorePhase = undefined;
      applyImportButton.textContent = "Apply backup";
      reader?.setAttribute("aria-busy", "false");
      updateImportControls();
      if (!navigationRunning && pendingNavigation) {
        const request = pendingNavigation;
        pendingNavigation = undefined;
        void requestNavigation(
          request.hash,
          request.fromHistory,
          request.leaveWithoutSaving,
        );
      }
    }
  }

  applyImportButton.addEventListener("click", () => {
    void applyCourseBackup();
  });

  function renderChapter(
    selection: ChapterSelection,
    checkDraftReads = false,
    scrollToSelection = true,
  ): void {
    currentChapterId = selection.chapter.id;
    renderGeneration += 1;
    const generation = renderGeneration;
    currentRenderFailureCount = 0;
    for (const panel of chatPanels) panel.dispose();
    chatPanels.clear();
    disposeGuidanceViews();
    predictionScratchpads.disposeViews();
    const chapterIndex = course.chapters.indexOf(selection.chapter) + 1;
    const chapterIntro = element("header", "chapter-intro");
    chapterIntro.append(
      element(
        "p",
        "chapter-kicker",
        `Chapter ${String(chapterIndex).padStart(2, "0")}`,
      ),
      element("h2", "chapter-title", selection.chapter.title),
    );
    main.replaceChildren(chapterIntro);
    currentLocation.textContent = `Chapter ${chapterIndex} of ${course.chapters.length} · ${selection.chapter.title}`;
    mounts = [];
    const renderedNoticeModules = new Set<string>();

    for (const block of selection.chapter.blocks) {
      if (
        isBuiltModuleBlock(block) &&
        !renderedNoticeModules.has(block.moduleId)
      ) {
        for (const { moduleId, notice } of moduleNotices) {
          if (moduleId === block.moduleId) {
            main.append(element("p", "module-notice", notice));
          }
        }
        renderedNoticeModules.add(block.moduleId);
      }
      if (block.kind === "prose") {
        renderProse(main, selection.chapter.id, block);
      } else if (block.kind === "prediction") {
        predictionScratchpads.renderBlock(
          main,
          selection.chapter.id,
          block,
          generation,
          () => generation === renderGeneration,
          checkDraftReads,
          pendingMounts,
          () => {
            if (generation === renderGeneration) currentRenderFailureCount += 1;
          },
        );
      } else if (block.kind === "checkpoint") {
        renderCheckpoint(
          main,
          selection.chapter.id,
          block,
          checkpointDownloadUrl,
        );
      } else {
        renderModuleBlock(
          main,
          selection.chapter.id,
          block,
          generation,
          course,
          courseModules,
          store,
          storageError,
          (mounted) => mounts.push(mounted),
          () => generation === renderGeneration,
          () => {
            if (generation === renderGeneration) currentRenderFailureCount += 1;
          },
          checkDraftReads,
          pendingMounts,
          guidanceProgressFor,
          retainedGuidanceReveals,
          (dispose) => guidanceViewDisposers.add(dispose),
          predictionScratchpads,
          lessonChatState,
          flashCompanionsEnabled,
          companionCatalog,
        );
        continue;
      }
      mountNonModuleCompanionActions(
        main,
        course.id,
        block.id,
        companionCatalog,
        flashCompanionsEnabled,
      );
    }
    const chapterFooter = element("footer", "chapter-footer");
    const footerLicensesLink = element(
      "a",
      "chapter-licenses-link",
      "Licenses",
    );
    footerLicensesLink.href = "#licenses";
    footerLicensesLink.addEventListener("click", (event) => {
      event.preventDefault();
      openLicenses(footerLicensesLink);
    });
    chapterFooter.append(footerLicensesLink);
    main.append(chapterFooter);
    setActiveChapter(navigation, chapterList, course, selection.chapter.id);
    if (scrollToSelection) {
      scrollToBlock(selection.block.id, selection.chapter.id);
    }
  }

  function renderUnknownLocation(): void {
    currentChapterId = undefined;
    renderGeneration += 1;
    for (const panel of chatPanels) panel.dispose();
    chatPanels.clear();
    disposeGuidanceViews();
    predictionScratchpads.disposeViews();
    main.replaceChildren(
      element("h2", "chapter-title", "Link not found"),
      element("p", "not-found", "This chapter or block link is unavailable."),
    );
    currentLocation.textContent = "Link not found";
    setActiveChapter(navigation, chapterList, course, undefined);
  }

  function selectedLocation(hash: string): ChapterSelection | null {
    if (!hash) {
      const chapter = course.chapters[0];
      return { chapter, block: chapter.blocks[0] };
    }
    const [chapterId, blockId] = hash.slice(1).split("/");
    const chapter = course.chapters.find((item) => item.id === chapterId);
    const block = chapter?.blocks.find((item) => item.id === blockId);
    return chapter && block ? { chapter, block } : null;
  }

  function setLocation(hash: string, fromHistory: boolean): void {
    if (fromHistory) {
      currentHash = hash;
      return;
    }
    history.pushState(null, "", hash);
    currentHash = hash;
  }

  function replaceHistoryLocation(hash: string): void {
    history.replaceState(null, "", hash || location.href.split("#", 1)[0]);
  }

  async function requestNavigation(
    hash: string,
    fromHistory = false,
    leaveWithoutSaving = false,
  ): Promise<void> {
    if (restoreApplying || backupRunning) {
      pendingNavigation = {
        sequence: ++navigationSequence,
        hash,
        fromHistory,
        leaveWithoutSaving,
      };
      return;
    }
    if (
      restoreReading ||
      restoreRaw !== undefined ||
      restorePreview !== undefined
    ) {
      clearImportState("Backup preview cancelled because navigation began.");
    }
    const selection = selectedLocation(hash);
    if (!selection) {
      navigationSequence += 1;
      pendingNavigation = undefined;
      if (currentChapterId === undefined) renderUnknownLocation();
      else if (location.hash !== currentHash) {
        replaceHistoryLocation(currentHash);
      }
      return;
    }
    pendingNavigation = {
      sequence: ++navigationSequence,
      hash,
      fromHistory,
      leaveWithoutSaving,
    };
    if (navigationRunning) return;
    navigationRunning = true;
    reader?.setAttribute("aria-busy", "true");
    updateImportControls();
    try {
      while (pendingNavigation) {
        const request = pendingNavigation;
        pendingNavigation = undefined;
        const target = selectedLocation(request.hash);
        if (!target) continue;
        const targetHash =
          request.hash ||
          (request.fromHistory
            ? ""
            : `#${target.chapter.id}/${target.block.id}`);
        if (target.chapter.id === currentChapterId) {
          setLocation(targetHash, request.fromHistory);
          departureNotice.hidden = true;
          if (targetHash) scrollToBlock(target.block.id, target.chapter.id);
          else window.scrollTo(0, 0);
          continue;
        }

        const settled = await settlePendingMounts();
        const predictionsSaved = await predictionScratchpads.flush();
        if (request.sequence !== navigationSequence) continue;
        const entries = mounts.map(({ workbench, moduleBlock }) => ({
          prepareDeparture: () => workbench.prepareDeparture(),
          dispose() {
            workbench.dispose();
            moduleBlock.dispose();
          },
        }));
        const canLeave =
          settled &&
          (request.leaveWithoutSaving
            ? true
            : predictionsSaved &&
              (await departChapter(
                entries,
                () => request.sequence === navigationSequence,
              )));
        if (request.sequence !== navigationSequence) continue;
        if (!canLeave) {
          const shownHash =
            currentHash ||
            (currentChapterId === undefined
              ? currentDisplayedHash(course, currentChapterId)
              : "");
          if (location.hash !== shownHash) {
            replaceHistoryLocation(shownHash);
          }
          currentHash = shownHash;
          showDepartureNotice(departureNotice, () => {
            if (request.sequence !== navigationSequence) return;
            departureNotice.hidden = true;
            void requestNavigation(request.hash, false, true);
          });
          break;
        }
        if (request.leaveWithoutSaving) disposeMounts(mounts);
        mounts = [];
        setLocation(targetHash, request.fromHistory);
        departureNotice.hidden = true;
        renderChapter(target, false, Boolean(targetHash));
        if (!targetHash) window.scrollTo(0, 0);
      }
    } finally {
      navigationRunning = false;
      reader?.setAttribute("aria-busy", "false");
      updateImportControls();
    }
  }

  function onNavigationClick(event: MouseEvent): void {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const link = target.closest<HTMLAnchorElement>("a.chapter-link");
    if (!link) return;
    event.preventDefault();
    setContentsOpen(false);
    void requestNavigation(link.hash);
  }

  navigation.addEventListener("click", onNavigationClick);
  window.addEventListener("hashchange", () => {
    if (location.hash !== currentHash)
      void requestNavigation(location.hash, true);
  });
  window.addEventListener("popstate", () => {
    if (location.hash !== currentHash)
      void requestNavigation(location.hash, true);
  });
  window.addEventListener("pagehide", (event) => {
    if (event.persisted) return;

    void predictionScratchpads.flush();
    disposeCheckpointDownloads();
    for (const panel of chatPanels) panel.dispose();
    chatPanels.clear();
    disposeGuidanceViews();
    predictionScratchpads.disposeViews();
    disposeMounts(mounts);
    for (const module of courseModules.values()) module.dispose();
    store?.close();
  });

  setActiveChapter(navigation, chapterList, course, undefined);
  const openedWithHash = Boolean(location.hash);
  const initial = selectedLocation(location.hash);
  if (!initial) {
    renderUnknownLocation();
    return;
  }
  renderChapter(initial, false, openedWithHash);

  async function settlePendingMounts(): Promise<boolean> {
    while (pendingMounts.size > 0) {
      await Promise.all([...pendingMounts]);
    }
    return true;
  }
}

function mountNonModuleCompanionActions(
  main: HTMLElement,
  courseId: string,
  blockId: string,
  catalog: CompanionCatalog | CompanionCatalogMetadata | undefined,
  flashCompanionsEnabled: boolean,
): (() => void) | undefined {
  const hasAuthoredSection =
    catalog?.course_id === courseId &&
    catalog.sections.some((section) => section.section_id === blockId);
  const isLegacyPilot =
    flashCompanionsEnabled &&
    courseId === "pagecraft-row-codec" &&
    blockId === "codec-exercise";
  if (!hasAuthoredSection && !isLegacyPilot) return;
  const host = main.lastElementChild;
  if (!(host instanceof HTMLElement) || host.id !== blockId) return;
  return mountCompanionActions(
    host,
    courseId,
    blockId,
    catalog,
    flashCompanionsEnabled,
  );
}

function renderProse(
  main: HTMLElement,
  chapterId: string,
  block: BuiltProseBlock,
): void {
  const section = element("section", "prose-block");
  section.id = block.id;
  section.innerHTML = block.html;
  const permalink = element("a", "block-permalink", "Link to block");
  permalink.href = `#${chapterId}/${block.id}`;
  permalink.setAttribute("aria-label", `Link to ${block.id}`);
  section.prepend(permalink);
  main.append(section);
}

function renderCheckpoint(
  main: HTMLElement,
  chapterId: string,
  block: BuiltCheckpointBlock,
  getDownloadUrl: (block: BuiltCheckpointBlock) => string,
): void {
  const section = element("section", "checkpoint-block");
  section.id = block.id;
  const permalink = element("a", "block-permalink", "Link to block");
  permalink.href = `#${chapterId}/${block.id}`;
  permalink.setAttribute("aria-label", `Link to ${block.title}`);
  section.append(permalink, element("h3", "block-title", block.title));

  const instructions = element("div", "checkpoint-instructions");
  instructions.innerHTML = block.instructionsHtml;
  const file = element("p", "checkpoint-file");
  file.append("File: ", element("code", "", block.filename));
  const size = element("p", "checkpoint-size", `${block.size} bytes`);
  const download = element(
    "button",
    "checkpoint-download",
    `Download ${block.filename}`,
  );
  download.type = "button";
  download.addEventListener("click", () => {
    const link = element("a", "");
    link.href = getDownloadUrl(block);
    link.download = block.filename;
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
  });
  section.append(instructions, file, size, download);
  main.append(section);
}

function renderModuleBlock(
  main: HTMLElement,
  chapterId: string,
  block: BuiltModuleBlock,
  generation: number,
  course: BuiltCourse,
  courseModules: Map<string, BrowserCourseModule>,
  store: BrowserStore | null,
  storageError: string | null,
  retain: (mounted: ActiveBlockMount) => void,
  isCurrentRender: () => boolean,
  markMountFailure: () => void,
  checkDraftReads: boolean,
  pendingMounts: Set<Promise<void>>,
  guidanceProgressFor: (
    blockId: string,
    guidance: BuiltExerciseGuidance,
  ) => GuidanceRevealProgress,
  getGuidanceReveals: () => BackupGuidanceReveal[],
  retainGuidanceView: (dispose: () => void) => void,
  predictionScratchpads: PredictionScratchpads,
  lessonChat: LessonChatReaderState | undefined,
  flashCompanionsEnabled: boolean,
  companionCatalog: CompanionCatalog | CompanionCatalogMetadata | undefined,
): void {
  const section = element("section", "workbench-block");
  section.id = block.id;
  const permalink = element("a", "block-permalink", "Link to block");
  permalink.href = `#${chapterId}/${block.id}`;
  permalink.setAttribute("aria-label", `Link to ${block.title}`);
  section.append(permalink, element("h3", "block-title", block.title));
  predictionScratchpads.renderReminders(section, chapterId, block.id);
  const workbenchElement = element("div", "workbench-mount");
  const resultElement = element("div", "module-result");
  const chatAnchor = element("div", "lesson-chat-anchor");
  section.append(workbenchElement, resultElement, chatAnchor);
  const unlockCompanions = mountCompanionActions(
    section,
    course.id,
    block.id,
    companionCatalog,
    flashCompanionsEnabled,
  );
  let describeResultForChat: (() => string) | undefined;
  const chatPanel = lessonChat
    ? mountLessonChatPanel({
        course,
        chapterId,
        block,
        host: chatAnchor,
        enabled: lessonChat.enabled,
        activitySnapshots: lessonChat.activitySnapshots,
        usedChatBlockIds: lessonChat.usedChatBlockIds,
        describeResultForChat: () => describeResultForChat?.() ?? "",
        getThread: () =>
          getOrCreateLessonChatThread(lessonChat.threads, block.id),
        setThread: (thread) => lessonChat.threads.set(block.id, thread),
      })
    : undefined;
  if (chatPanel && lessonChat) lessonChat.panels.add(chatPanel);
  const guidanceView = block.guidance
    ? renderExerciseGuidance(
        section,
        course.id,
        block.id,
        block.guidance,
        store,
        storageError,
        guidanceProgressFor(block.id, block.guidance),
      )
    : undefined;
  if (guidanceView) retainGuidanceView(guidanceView.dispose);
  main.append(section);

  const module = courseModules.get(block.moduleId);
  if (!module) {
    resultElement.textContent = `The selected module "${block.moduleId}" is unavailable.`;
    markMountFailure();
    return;
  }
  let moduleBlock: MountedBrowserModuleBlock;
  try {
    moduleBlock = module.mountBlock({ block, resultElement });
  } catch (error) {
    resultElement.textContent = errorMessage(error);
    markMountFailure();
    return;
  }

  describeResultForChat = moduleBlock.describeResultForChat;

  const predictionCaptures = new Map<
    WorkbenchOperationSnapshot["operation"],
    Promise<LessonChatPrediction[] | null>
  >();
  const mounting = mountWorkbenchForBlock(
    workbenchElement,
    block,
    course,
    moduleBlock.runtime,
    store,
    storageError,
    getGuidanceReveals,
    ({ operation }) => {
      if (!lessonChat || !chatPanel || !isCurrentRender()) return;
      predictionCaptures.set(
        operation,
        lessonChat.predictionScratchpads.readPredictionsForChat(block.id),
      );
    },
    (snapshot) => {
      if (!lessonChat || !chatPanel || !isCurrentRender()) return;
      const resultDetails = snapshot.result.details?.trim();
      const result = [
        describeResultForChat?.().trim() || snapshot.visibleResult,
        resultDetails ? `Details:\n${resultDetails}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const predictions =
        predictionCaptures.get(snapshot.operation) ??
        lessonChat.predictionScratchpads.readPredictionsForChat(block.id);
      predictionCaptures.delete(snapshot.operation);
      void predictions.then((predictionSnapshot) => {
        if (!isCurrentRender()) return;
        const captured: LessonChatSubmissionSnapshot = {
          source: snapshot.source,
          result,
          predictions: predictionSnapshot,
        };
        lessonChat.activitySnapshots.set(block.id, captured);
        chatPanel.submissionCompleted(captured);
      });
    },
    unlockCompanions
      ? () => {
          if (isCurrentRender()) unlockCompanions();
        }
      : undefined,
    unlockCompanions?.invalidateCurrentSource
      ? () => {
          if (isCurrentRender()) {
            unlockCompanions.invalidateCurrentSource?.();
          }
        }
      : undefined,
  )
    .then((workbench) => {
      const mounted = { workbench, moduleBlock };
      if (!isCurrentRender()) {
        workbench.dispose();
        moduleBlock.dispose();
        return;
      }
      if (checkDraftReads && workbench.initialDraftLoadFailed) {
        workbench.dispose();
        moduleBlock.dispose();
        resultElement.textContent =
          "The saved draft could not be reloaded after restoring the backup.";
        markMountFailure();
        return;
      }
      retain(mounted);
    })
    .catch((error: unknown) => {
      moduleBlock.dispose();
      resultElement.textContent = errorMessage(error);
      markMountFailure();
    });
  pendingMounts.add(mounting);
  void mounting.finally(() => pendingMounts.delete(mounting));
}

function mountLessonChatPanel(
  options: LessonChatPanelOptions,
): LessonChatPanelController {
  let submission = options.activitySnapshots.get(options.block.id);
  let enabled = options.enabled();
  let disposed = false;
  const panel = element("section", "lesson-chat-panel");
  panel.hidden = true;
  const askButton = element("button", "lesson-chat-ask", "Ask about this");
  askButton.type = "button";
  askButton.setAttribute("aria-expanded", "false");
  const form = element("div", "lesson-chat-form");
  form.hidden = true;
  const disclosure = element(
    "p",
    "lesson-chat-disclosure",
    "When you send, your question is sent to the lesson tutor with visible lesson content, your prediction, the submitted source and result, and this thread's turns.",
  );
  const conversation = element("div", "lesson-chat-conversation");
  conversation.setAttribute("aria-label", "Tutor conversation");
  conversation.setAttribute("aria-live", "polite");
  const questionInput = document.createElement("textarea");
  questionInput.rows = 3;
  questionInput.setAttribute("aria-label", "Question for tutor");
  questionInput.placeholder = "Ask a question about this result";
  const sendButton = element("button", "lesson-chat-send", "Send question");
  sendButton.type = "button";
  const status = element("p", "lesson-chat-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  form.append(disclosure, conversation, questionInput, sendButton, status);
  panel.append(askButton, form);
  options.host.append(panel);

  let thread = options.getThread();

  function renderConversation(): void {
    conversation.replaceChildren();
    for (let index = 0; index < thread.turns.length; index += 2) {
      const question = thread.turns[index];
      const answer = thread.turns[index + 1];
      const exchange = element("article", "lesson-chat-exchange");
      exchange.append(
        element("p", "lesson-chat-question-label", "You asked"),
        element("pre", "lesson-chat-question", question?.content ?? ""),
      );
      if (answer?.role === "assistant") {
        const answerText = element("pre", "lesson-chat-answer");
        renderLessonChatAnswer(answerText, answer.content);
        exchange.append(
          element("p", "lesson-chat-answer-label", "Tutor"),
          answerText,
        );
      }
      conversation.append(exchange);
    }
    questionInput.value = thread.draft;
    status.textContent = thread.pending
      ? "Asking the lesson tutor…"
      : thread.error;
    sendButton.disabled = thread.pending || !enabled || !submission;
  }

  function updateVisibility(): void {
    const visible = enabled && Boolean(submission);
    panel.hidden = !visible;
    askButton.hidden = !visible;
    if (!visible) {
      form.hidden = true;
      askButton.setAttribute("aria-expanded", "false");
    }
    renderConversation();
  }

  async function sendQuestion(): Promise<void> {
    const question = questionInput.value;
    thread.draft = question;
    thread.error = "";
    if (!question.trim()) {
      thread.error = "Enter a question before sending.";
      renderConversation();
      return;
    }
    if (!enabled || !submission || disposed) return;

    const activeThread = thread;
    const requestRevision = ++activeThread.requestRevision;
    const controller = new AbortController();
    activeThread.controller = controller;
    activeThread.pending = true;
    renderConversation();
    const isCurrentRequest = () =>
      !disposed &&
      enabled &&
      options.enabled() &&
      options.getThread() === activeThread &&
      activeThread.requestRevision === requestRevision;
    const timeout = window.setTimeout(() => controller.abort(), 65_000);

    try {
      if (!submission.predictions) {
        throw new Error(
          "The saved prediction could not be loaded, so lesson context is unavailable. Your question is still here; reload the lesson and try again.",
        );
      }
      const contextSeed = activeThread.contextSeed ?? {
        activitySnapshots: new Map(options.activitySnapshots),
        usedChatBlockIds: new Set(options.usedChatBlockIds),
      };
      const selectedResult = options.describeResultForChat?.().trim();
      const currentSubmission = selectedResult
        ? { ...submission, result: selectedResult }
        : submission;
      const requestContext = buildLessonChatContext({
        course: options.course,
        chapterId: options.chapterId,
        blockId: options.block.id,
        submitted: currentSubmission,
        predictions: submission.predictions,
        activitySnapshots: contextSeed.activitySnapshots,
        usedChatBlockIds: contextSeed.usedChatBlockIds,
      });
      const answer = await sendLessonChatQuestion(
        {
          courseId: options.course.id,
          chapterId: options.chapterId,
          blockId: options.block.id,
          question,
          context: requestContext,
          turns: activeThread.turns,
        },
        { signal: controller.signal },
      );
      if (!isCurrentRequest()) return;
      activeThread.contextSeed = contextSeed;
      options.usedChatBlockIds.add(options.block.id);
      activeThread.turns.push(
        { role: "user", content: question },
        { role: "assistant", content: answer },
      );
      if (activeThread.draft === question) activeThread.draft = "";
      activeThread.error = "";
    } catch (error) {
      if (isCurrentRequest()) {
        activeThread.error = errorMessage(error);
      }
    } finally {
      window.clearTimeout(timeout);
      if (activeThread.requestRevision === requestRevision) {
        activeThread.pending = false;
        activeThread.controller = undefined;
      }
      if (!disposed && options.getThread() === activeThread) {
        renderConversation();
      }
    }
  }

  askButton.addEventListener("click", () => {
    if (!enabled || !submission) return;
    form.hidden = !form.hidden;
    askButton.setAttribute("aria-expanded", String(!form.hidden));
    if (!form.hidden) questionInput.focus();
  });
  questionInput.addEventListener("input", () => {
    thread.draft = questionInput.value;
  });
  sendButton.addEventListener("click", () => void sendQuestion());
  updateVisibility();

  return {
    setEnabled(nextEnabled) {
      enabled = nextEnabled && options.enabled();
      if (!enabled) {
        thread.requestRevision += 1;
        thread.controller?.abort();
        thread.controller = undefined;
        thread.pending = false;
      }
      updateVisibility();
    },
    submissionCompleted(snapshot) {
      if (disposed) return;
      thread.controller?.abort();
      const next = createLessonChatThread(thread.draft);
      thread = next;
      options.setThread(next);
      submission = snapshot;
      updateVisibility();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      thread.requestRevision += 1;
      thread.controller?.abort();
      thread.controller = undefined;
      if (thread.pending) {
        thread.pending = false;
        thread.error =
          "The tutor request was interrupted. Your question is still here; try again.";
      }
      panel.remove();
    },
  };
}

function createLessonChatThread(draft = ""): LessonChatThreadState {
  return {
    contextSeed: undefined,
    turns: [],
    draft,
    error: "",
    requestRevision: 0,
    pending: false,
    controller: undefined,
  };
}

function getOrCreateLessonChatThread(
  threads: Map<string, LessonChatThreadState>,
  blockId: string,
): LessonChatThreadState {
  let thread = threads.get(blockId);
  if (!thread) {
    thread = createLessonChatThread();
    threads.set(blockId, thread);
  }
  return thread;
}

function renderLessonChatAnswer(container: HTMLElement, answer: string): void {
  const inlineCode = /(`+)([\s\S]*?)\1/g;
  let cursor = 0;
  for (const match of answer.matchAll(inlineCode)) {
    const index = match.index ?? 0;
    if (index > cursor) {
      container.append(document.createTextNode(answer.slice(cursor, index)));
    }
    const code = document.createElement("code");
    code.textContent = match[2];
    container.append(code);
    cursor = index + match[0].length;
  }
  if (cursor < answer.length) {
    container.append(document.createTextNode(answer.slice(cursor)));
  }
}

function lessonChatStorage(): ChatStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function renderExerciseGuidance(
  section: HTMLElement,
  courseId: string,
  blockId: string,
  guidance: BuiltExerciseGuidance,
  store: BrowserStore | null,
  storageError: string | null,
  progress: GuidanceRevealProgress,
): GuidanceProgressView {
  const container = element("section", "exercise-guidance");
  container.setAttribute("aria-label", "Exercise guidance");
  container.append(element("h4", "exercise-guidance-title", "Guidance"));
  const status = element("p", "guidance-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const interactedHints = new Set<string>();
  const hintControls = new Map<
    string,
    { button: HTMLButtonElement; content: HTMLDivElement }
  >();
  let solutionInteracted = false;
  let solutionButton: HTMLButtonElement;
  let solutionContent: HTMLDivElement | undefined;

  function setHintExpanded(hintId: string, expanded: boolean): void {
    const control = hintControls.get(hintId);
    if (!control) return;
    control.content.hidden = !expanded;
    control.button.setAttribute("aria-expanded", String(expanded));
    const hint = guidance.hints.find((item) => item.id === hintId);
    if (hint) {
      control.button.textContent = `${expanded ? "Hide" : "Reveal"} hint: ${hint.title}`;
    }
  }

  function ensureSolutionContent(): HTMLDivElement {
    if (solutionContent) return solutionContent;
    solutionContent = element("div", "guidance-content solution-content");
    const code = element("code", "solution-source", guidance.solution.source);
    const pre = element("pre", "solution-source-container");
    pre.append(code);
    const explanation = element("div", "solution-explanation");
    explanation.innerHTML = guidance.solution.explanationHtml;
    solutionContent.append(
      element("h5", "solution-source-title", "Solution source"),
      pre,
      element("h5", "solution-explanation-title", "Explanation"),
      explanation,
    );
    container.insertBefore(solutionContent, solutionButton);
    return solutionContent;
  }

  function setSolutionExpanded(expanded: boolean): void {
    const content = ensureSolutionContent();
    content.hidden = !expanded;
    solutionButton.setAttribute("aria-expanded", String(expanded));
    solutionButton.textContent = expanded ? "Hide solution" : "Reveal solution";
  }

  function updateGuidanceStatus({
    reveal,
    pendingCount,
    savesInFlight,
  }: GuidanceRevealProgressStatus): void {
    for (const hintId of reveal?.hintIds ?? []) {
      if (!interactedHints.has(hintId)) setHintExpanded(hintId, true);
    }
    if (reveal?.solutionViewed && !solutionInteracted) {
      setSolutionExpanded(true);
    }
    if (!store) {
      status.textContent = storageError
        ? `Visible guidance is not saved because browser storage is unavailable: ${storageError}`
        : "Visible guidance is not saved because browser storage is unavailable.";
      return;
    }
    if (pendingCount === 0) {
      status.textContent =
        "All visible guidance reveals are saved in this browser.";
    } else if (savesInFlight > 0) {
      status.textContent = `Saving guidance reveals; ${pendingCount} remain unconfirmed.`;
    } else {
      status.textContent = `${pendingCount} visible guidance reveal${pendingCount === 1 ? "" : "s"} could not be saved. Hide and reveal again to retry, or export recovery.`;
    }
  }

  for (const hint of guidance.hints) {
    const button = element(
      "button",
      "guidance-reveal",
      `Reveal hint: ${hint.title}`,
    );
    button.type = "button";
    button.setAttribute("aria-expanded", "false");
    const content = element("div", "guidance-content");
    content.hidden = true;
    content.innerHTML = hint.html;
    hintControls.set(hint.id, { button, content });
    button.addEventListener("click", () => {
      interactedHints.add(hint.id);
      const expanded = content.hidden !== false;
      setHintExpanded(hint.id, expanded);
      if (expanded) {
        progress.revealHint(hint.id);
      }
    });
    container.append(button, content);
  }

  solutionButton = element("button", "guidance-reveal", "Reveal solution");
  solutionButton.type = "button";
  solutionButton.setAttribute("aria-expanded", "false");
  solutionButton.addEventListener("click", () => {
    solutionInteracted = true;
    const expanded = solutionContent?.hidden !== false;
    setSolutionExpanded(expanded);
    if (expanded) {
      progress.revealSolution();
    }
  });
  container.append(solutionButton, status);
  section.append(container);

  const unsubscribe = progress.subscribe(updateGuidanceStatus);
  let disposed = false;
  if (store) {
    void store
      .loadGuidanceReveal({
        courseId,
        blockId,
        guidanceRevision: guidance.revision,
      })
      .then((saved) => {
        progress.hydrate(saved);
      })
      .catch(() => {
        if (!disposed) {
          status.textContent =
            "Previously viewed guidance could not be loaded from this browser.";
        }
      });
  }

  return {
    dispose() {
      disposed = true;
      unsubscribe();
    },
  };
}

async function mountWorkbenchForBlock(
  element: HTMLElement,
  block: BuiltModuleBlock,
  course: BuiltCourse,
  runtime: Awaited<ReturnType<BrowserCourseModule["mountBlock"]>>["runtime"],
  store: BrowserStore | null,
  storageError: string | null,
  getGuidanceReveals?: () => readonly BackupGuidanceReveal[],
  onOperationStart?: (submission: WorkbenchOperationStart) => void,
  onOperationComplete?: (snapshot: WorkbenchOperationSnapshot) => void,
  onCurrentSourceVerified?: () => void,
  onCurrentCheckEligibilityInvalidated?: () => void,
): Promise<Awaited<ReturnType<typeof mountWorkbench>>> {
  const common = {
    element,
    courseId: course.id,
    courseRevision: course.revision,
    blockId: block.id,
    exerciseRevision: block.exerciseRevision,
    initialSource: block.source,
    store,
    storageError,
    getGuidanceReveals,
    showBackupButton: false,
    onOperationStart,
    onOperationComplete,
    onCurrentSourceVerified,
    onCurrentCheckEligibilityInvalidated,
  };
  if (block.checkRevision !== undefined) {
    if (!runtime.check) {
      throw new Error(
        `Block "${block.id}" was built with Check intent, but its selected runtime has no Check operation.`,
      );
    }
    return mountWorkbench({
      ...common,
      runtime,
      checkRevision: block.checkRevision,
    });
  }
  if (runtime.check) {
    throw new Error(
      `Block "${block.id}" was built without Check intent, but its selected runtime provides a Check operation.`,
    );
  }
  return mountWorkbench({ ...common, runtime });
}

function downloadCourseBackup(serialized: string): void {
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

function setActiveChapter(
  navigation: HTMLElement,
  chapterList: HTMLOListElement,
  course: BuiltCourse,
  currentId: string | undefined,
): void {
  chapterList.replaceChildren();
  for (const chapter of course.chapters) {
    const block = chapter.blocks[0];
    const link = element("a", "chapter-link", chapter.title);
    link.href = `#${chapter.id}/${block.id}`;
    if (chapter.id === currentId) link.setAttribute("aria-current", "page");
    const entry = element("li", "chapter-item");
    entry.append(link);
    chapterList.append(entry);
  }
  const closeButton = navigation.querySelector(".close-contents");
  navigation.replaceChildren(
    ...(closeButton ? [closeButton, chapterList] : [chapterList]),
  );
}

function showDepartureNotice(
  notice: HTMLElement,
  leaveWithoutSaving: () => void,
): void {
  const message = element(
    "p",
    "departure-message",
    "This chapter has edits that could not be confirmed as saved. Stay and keep editing, export the affected blocks, or choose to leave without saving.",
  );
  const leave = element(
    "button",
    "leave-without-saving",
    "Leave without saving",
  );
  leave.type = "button";
  leave.addEventListener("click", leaveWithoutSaving, { once: true });
  const stay = element("button", "stay-in-chapter", "Keep editing");
  stay.type = "button";
  stay.addEventListener("click", () => {
    notice.hidden = true;
  });
  notice.replaceChildren(message, leave, stay);
  notice.hidden = false;
}

function currentDisplayedHash(
  course: BuiltCourse,
  currentChapterId: string | undefined,
): string {
  const chapter = course.chapters.find((item) => item.id === currentChapterId);
  const block = chapter?.blocks[0];
  return chapter && block ? `#${chapter.id}/${block.id}` : "";
}

function scrollToBlock(blockId: string, _chapterId: string): void {
  document.getElementById(blockId)?.scrollIntoView({ block: "start" });
}

function disposeMounts(blocks: readonly ActiveBlockMount[]): void {
  for (const { workbench, moduleBlock } of blocks) {
    workbench.dispose();
    moduleBlock.dispose();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isBuiltModuleBlock(block: BuiltBlock): block is BuiltModuleBlock {
  return (
    block.kind === "example" ||
    block.kind === "exercise" ||
    block.kind === "lab"
  );
}

function parseStandaloneBoot(value: string): StandaloneBootData {
  const boot = JSON.parse(value);
  if (
    !isRecord(boot) ||
    !Object.hasOwn(boot, "course") ||
    !isRecord(boot.assets) ||
    !Array.isArray(boot.notices)
  ) {
    throw new Error("Standalone course data is invalid.");
  }
  return {
    course: boot.course,
    assets: boot.assets,
    notices: parseLicenseNotices(boot.notices),
  };
}

function parseLicenseNotices(value: unknown): LicenseNotice[] {
  if (!Array.isArray(value)) {
    throw new Error("License notice data is invalid.");
  }
  return value.map((notice) => {
    if (
      !isRecord(notice) ||
      typeof notice.title !== "string" ||
      typeof notice.text !== "string"
    ) {
      throw new Error("License notice data is invalid.");
    }
    return { title: notice.title, text: notice.text };
  });
}

function createAssetByteLoader(
  moduleId: string,
  declaredAssets: ReadonlySet<string>,
  standalone: boolean,
  embeddedAssets: Record<string, unknown> | undefined,
): (name: string) => Promise<Uint8Array> {
  return async (name) => {
    if (!declaredAssets.has(name)) {
      throw new Error(
        `Browser asset "${name}" is not declared by module "${moduleId}".`,
      );
    }
    if (!standalone) {
      const response = await fetch(`./${encodeURIComponent(name)}`);
      if (!response.ok) {
        throw new Error(
          `Browser asset "${name}" request failed with HTTP ${response.status}.`,
        );
      }
      return new Uint8Array(await response.arrayBuffer());
    }

    const moduleAssets = embeddedAssets?.[moduleId];
    if (
      !embeddedAssets ||
      !Object.hasOwn(embeddedAssets, moduleId) ||
      !isRecord(moduleAssets) ||
      !Object.hasOwn(moduleAssets, name)
    ) {
      throw new Error(
        `Embedded browser asset "${name}" is missing for module "${moduleId}".`,
      );
    }
    const encoded = moduleAssets[name];
    if (
      typeof encoded !== "string" ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        encoded,
      )
    ) {
      throw new Error(
        `Embedded browser asset "${name}" is invalid for module "${moduleId}".`,
      );
    }
    const binary = atob(encoded);
    return Uint8Array.from(binary, (byte) => byte.charCodeAt(0));
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
