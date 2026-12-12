import type { BuiltBlock, BuiltCourse, BuiltModuleBlock } from "./manifest.ts";

export interface LessonChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface LessonChatRequest {
  courseId: string;
  chapterId: string;
  blockId: string;
  question: string;
  context: string;
  turns: LessonChatTurn[];
}

export interface LessonChatPrediction {
  id: string;
  title: string;
  text: string;
}

export interface LessonActivitySnapshot {
  source: string;
  result: string;
}

export interface LessonChatPreference {
  enabled: boolean;
  available: boolean;
  message?: string;
}

export interface ChatStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const lessonChatRoute = "/api/lesson-chat";
export const lessonChatPreferenceKey = "tutorial-workbench.lesson-chat";
export const maximumLessonChatQuestionBytes = 4 * 1024;
export const maximumLessonChatContextBytes = 24 * 1024;
export const maximumLessonChatTurns = 12;
export const maximumLessonChatTurnBytes = 4 * 1024;
const maximumConversationBytes = 24 * 1024;

const forbiddenControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function isLessonChatOriginAvailable(
  serviceEnabled: boolean,
  protocol: string,
  hostname: string,
): boolean {
  if (!serviceEnabled) return false;
  if (protocol === "https:") return true;
  if (protocol !== "http:") return false;
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1") return true;
  const loopbackAddress = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return Boolean(
    loopbackAddress &&
    loopbackAddress.slice(1).every((octet) => Number(octet) <= 255),
  );
}

export function readLessonChatPreference(
  storage: ChatStorage | null,
): LessonChatPreference {
  if (!storage) {
    return {
      enabled: false,
      available: false,
      message:
        "Lesson chat is off because browser settings storage is unavailable.",
    };
  }
  try {
    const value = storage.getItem(lessonChatPreferenceKey);
    if (value === null || value === "enabled") {
      return { enabled: true, available: true };
    }
    if (value === "disabled") {
      return { enabled: false, available: true };
    }
    return {
      enabled: false,
      available: false,
      message: "Lesson chat is off because its saved setting is invalid.",
    };
  } catch {
    return {
      enabled: false,
      available: false,
      message:
        "Lesson chat is off because browser settings storage is unavailable.",
    };
  }
}

export function writeLessonChatPreference(
  storage: ChatStorage | null,
  enabled: boolean,
): LessonChatPreference {
  if (!storage) {
    return {
      enabled: false,
      available: false,
      message:
        "Lesson chat is off because browser settings storage is unavailable.",
    };
  }
  try {
    storage.setItem(lessonChatPreferenceKey, enabled ? "enabled" : "disabled");
    return { enabled, available: true };
  } catch {
    return {
      enabled: false,
      available: false,
      message:
        "Lesson chat is off because browser settings could not be saved.",
    };
  }
}

export function normalizeLessonChatTurns(
  turns: readonly LessonChatTurn[],
): LessonChatTurn[] {
  const normalized = turns.slice(-maximumLessonChatTurns).map((turn) => ({
    role: turn.role,
    content: truncateUtf8(
      cleanChatText(turn.content),
      maximumLessonChatTurnBytes,
    ),
  }));
  let totalBytes = normalized.reduce(
    (sum, turn) => sum + utf8Length(turn.content),
    0,
  );
  while (normalized.length > 0 && totalBytes > maximumConversationBytes) {
    totalBytes -= utf8Length(normalized[0].content);
    normalized.shift();
  }
  return normalized;
}

export function buildLessonChatContext(options: {
  course: BuiltCourse;
  chapterId: string;
  blockId: string;
  submitted: LessonActivitySnapshot;
  predictions: readonly LessonChatPrediction[];
  activitySnapshots: ReadonlyMap<string, LessonActivitySnapshot>;
  usedChatBlockIds: ReadonlySet<string>;
}): string {
  const { course, chapterId, blockId, submitted } = options;
  const sequence = course.chapters.flatMap((chapter) =>
    chapter.blocks.map((block) => ({ chapter, block })),
  );
  const currentIndex = sequence.findIndex(
    ({ chapter, block }) => chapter.id === chapterId && block.id === blockId,
  );
  if (currentIndex < 0) {
    throw new Error("The current lesson activity is unavailable.");
  }

  const currentChapterStartIndex = sequence.findIndex(
    ({ chapter }) => chapter.id === chapterId,
  );
  let contextStartIndex = currentChapterStartIndex;
  for (let index = currentChapterStartIndex; index < currentIndex; index += 1) {
    if (options.usedChatBlockIds.has(sequence[index].block.id)) {
      contextStartIndex = index + 1;
    }
  }

  const selected = sequence.slice(contextStartIndex, currentIndex + 1);
  const authoredContext = selected.map(({ chapter, block }, index) =>
    renderAuthoredBlockContext(
      chapter.title,
      block,
      index === selected.length - 1,
      index === selected.length - 1
        ? undefined
        : options.activitySnapshots.get(block.id),
    ),
  );
  const currentBlockContext = authoredContext.at(-1) ?? "";
  const requiredContext = [
    currentBlockContext,
    `Current submitted source:\n${submitted.source}`,
    `Current visible result:\n${submitted.result}`,
    ...options.predictions.map(
      (prediction) =>
        `Prediction (${prediction.title}):\n${prediction.text || "No prediction written."}`,
    ),
  ].join("\n\n");
  const requiredBytes = utf8Length(requiredContext);
  if (requiredBytes > maximumLessonChatContextBytes) {
    throw new Error(
      "The submitted source, result, and prediction are too large to send as lesson context.",
    );
  }

  const availableBytes = maximumLessonChatContextBytes - requiredBytes;
  const earlierContext = authoredContext
    .slice(0, -1)
    .filter(Boolean)
    .join("\n\n");
  const separator = "\n\n";
  const separatorBytes = utf8Length(separator);
  const earlierBytes = utf8Length(earlierContext);
  let context = requiredContext;
  if (earlierBytes > 0 && earlierBytes + separatorBytes <= availableBytes) {
    context = `${earlierContext}${separator}${requiredContext}`;
  } else if (earlierBytes > 0) {
    const omittedMarker =
      "Earlier lesson context was shortened to fit the service limit.";
    const markerBytes = utf8Length(omittedMarker);
    const remainingBytes = maximumLessonChatContextBytes - requiredBytes;
    if (remainingBytes >= markerBytes + separatorBytes) {
      const tailBudget = Math.max(
        0,
        remainingBytes - markerBytes - separatorBytes * 2,
      );
      const earlierTail = tailUtf8(earlierContext, tailBudget);
      context = earlierTail
        ? `${omittedMarker}${separator}${earlierTail}${separator}${requiredContext}`
        : `${omittedMarker}${separator}${requiredContext}`;
    }
  }
  if (utf8Length(context) > maximumLessonChatContextBytes) {
    throw new Error("The lesson context is too large to send.");
  }
  return cleanChatText(context);
}

export async function sendLessonChatQuestion(
  request: LessonChatRequest,
  options: {
    fetcher?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  const question = cleanChatText(request.question);
  if (!question.trim()) throw new Error("Enter a question before sending.");
  if (utf8Length(question) > maximumLessonChatQuestionBytes) {
    throw new Error(
      "That question is too long to send. Shorten it and try again.",
    );
  }
  const context = truncateUtf8(
    cleanChatText(request.context),
    maximumLessonChatContextBytes,
  );
  const turns = normalizeLessonChatTurns(request.turns);
  const payload: LessonChatRequest = {
    courseId: request.courseId,
    chapterId: request.chapterId,
    blockId: request.blockId,
    question,
    context,
    turns,
  };
  const fetcher = options.fetcher ?? fetch;
  let response: Response;
  try {
    response = await fetcher(lessonChatRoute, {
      method: "POST",
      mode: "same-origin",
      credentials: "omit",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(
        "The tutor request timed out. Your question is still here; try again.",
      );
    }
    throw new Error(
      "The tutor could not be reached. Your question is still here; try again.",
    );
  }

  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new Error(
      "The tutor response was not readable. Your question is still here; try again.",
    );
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      "The tutor response was not usable. Your question is still here; try again.",
    );
  }
  const record = value as Record<string, unknown>;
  if (!response.ok) {
    const message =
      typeof record.error === "string" && record.error.trim()
        ? truncateUtf8(cleanChatText(record.error), 500)
        : "The tutor could not answer right now.";
    throw new Error(message);
  }
  if (typeof record.answer !== "string" || !record.answer.trim()) {
    throw new Error(
      "The tutor response was not usable. Your question is still here; try again.",
    );
  }
  if (utf8Length(record.answer) > 12 * 1024) {
    throw new Error(
      "The tutor response was too large to display. Your question is still here; try again.",
    );
  }
  return record.answer;
}

export function visibleLessonText(html: string): string {
  const markup = html.replace(
    /<(\/p|\/h[1-6]|\/li|\/pre|\/blockquote|\/tr|br)\b[^>]*>/gi,
    "\n",
  );
  if (typeof document !== "undefined") {
    const template = document.createElement("template");
    template.innerHTML = markup;
    template.content
      .querySelectorAll(
        "script, style, noscript, template, [hidden], [aria-hidden='true']",
      )
      .forEach((hidden) => hidden.remove());
    return cleanChatText(template.content.textContent ?? "").trim();
  }
  return cleanChatText(
    markup
      .replace(/<[^>]*>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/&amp;/gi, "&"),
  ).trim();
}

function renderAuthoredBlockContext(
  chapterTitle: string,
  block: BuiltBlock,
  isCurrent: boolean,
  snapshot: LessonActivitySnapshot | undefined,
): string {
  const header = `Chapter: ${chapterTitle}\nBlock: ${block.id}`;
  if (block.kind === "prose") {
    return `${header}\n${visibleLessonText(block.html)}`;
  }
  if (block.kind === "prediction") {
    return `${header}\nPrediction prompt (${block.title}): ${visibleLessonText(block.promptHtml)}`;
  }
  if (block.kind === "checkpoint") {
    return `${header}\nCheckpoint: ${block.title}\n${visibleLessonText(block.instructionsHtml)}\nDownload: ${block.filename} (${block.size} bytes)`;
  }
  const activity = block as BuiltModuleBlock;
  const description = `${header}\nActivity: ${activity.title} (${activity.kind}, ${activity.language} on ${activity.runtime})`;
  if (snapshot) {
    return `${description}\nSubmitted source:\n${snapshot.source}\nVisible result:\n${snapshot.result}`;
  }
  if (isCurrent) return description;
  return `${description}\nStarter source:\n${activity.source}`;
}

function cleanChatText(value: string): string {
  return value.replace(forbiddenControls, "");
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function truncateUtf8(value: string, maximumBytes: number): string {
  if (utf8Length(value) <= maximumBytes) return value;
  let result = "";
  let byteLength = 0;
  for (const character of value) {
    const characterBytes = utf8Length(character);
    if (byteLength + characterBytes > maximumBytes) break;
    result += character;
    byteLength += characterBytes;
  }
  return result;
}

function tailUtf8(value: string, maximumBytes: number): string {
  if (maximumBytes <= 0) return "";
  if (utf8Length(value) <= maximumBytes) return value;
  let result = "";
  let byteLength = 0;
  for (const character of [...value].reverse()) {
    const characterBytes = utf8Length(character);
    if (byteLength + characterBytes > maximumBytes) break;
    result = character + result;
    byteLength += characterBytes;
  }
  return result;
}
