import type { BuiltCourse, BuiltModuleBlock } from "./manifest.ts";

export const MAX_COMPANION_CATALOG_BYTES = 1024 * 1024;

export interface CompanionCard {
  id: string;
  front: string;
  back: string;
  archived?: boolean;
}

export interface CompanionSection {
  chapter_id: string;
  section_id: string;
  trigger: "check" | "manual";
  cards: CompanionCard[];
}

export interface CompanionCatalog {
  version: 1;
  course_id: string;
  deck: string;
  sections: CompanionSection[];
}

export interface CompanionSectionMetadata {
  chapter_id: string;
  section_id: string;
  trigger: CompanionSection["trigger"];
}

export interface CompanionCatalogMetadata {
  course_id: string;
  deck: string;
  sections: CompanionSectionMetadata[];
}

const cardIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const reservedIds = new Set(["constructor", "prototype"]);

export function companionCatalogMetadata(
  catalog: CompanionCatalog,
): CompanionCatalogMetadata {
  return {
    course_id: catalog.course_id,
    deck: catalog.deck,
    sections: catalog.sections.map(({ chapter_id, section_id, trigger }) => ({
      chapter_id,
      section_id,
      trigger,
    })),
  };
}

export function validateCompanionCatalog(
  value: unknown,
  course: BuiltCourse,
): CompanionCatalog {
  expectObject(value, "companions.json", [
    "version",
    "course_id",
    "deck",
    "sections",
  ]);
  if (value.version !== 1) {
    fail("companions.json version must be 1.");
  }
  const courseId = expectIdentifier(value.course_id, "companions.json course_id");
  if (courseId !== course.id) {
    fail("companions.json course_id must match course.json id.");
  }
  const deck = expectMarkdown(value.deck, "companions.json deck");
  expectArray(value.sections, "companions.json sections");

  const chapters = new Map(course.chapters.map((chapter) => [chapter.id, chapter]));
  const sectionIds = new Set<string>();
  const cardIds = new Set<string>();
  const sections = value.sections.map((sectionValue, sectionIndex) => {
    const context = `companions.json section ${sectionIndex + 1}`;
    expectObject(sectionValue, context, [
      "chapter_id",
      "section_id",
      "trigger",
      "cards",
    ]);
    const chapterId = expectIdentifier(
      sectionValue.chapter_id,
      `${context} chapter_id`,
    );
    const sectionId = expectIdentifier(
      sectionValue.section_id,
      `${context} section_id`,
    );
    const chapter = chapters.get(chapterId);
    const block = chapter?.blocks.find((candidate) => candidate.id === sectionId);
    if (!block) {
      fail(`${context} must name an existing chapter and block.`);
    }
    const key = `${chapterId}\u0000${sectionId}`;
    if (sectionIds.has(key)) {
      fail(`${context} reuses a chapter and block anchor.`);
    }
    sectionIds.add(key);

    const trigger = sectionValue.trigger;
    if (trigger !== "check" && trigger !== "manual") {
      fail(`${context} trigger must be check or manual.`);
    }
    const validatedTrigger = trigger as CompanionSection["trigger"];
    const hasCheck = isCheckedModuleBlock(block);
    if (validatedTrigger === "check" && !hasCheck) {
      fail(`${context} check trigger requires a block with Check.`);
    }
    if (validatedTrigger === "manual" && hasCheck) {
      fail(`${context} manual trigger requires a block without Check.`);
    }

    expectArray(sectionValue.cards, `${context} cards`);
    const cards = sectionValue.cards.map((cardValue, cardIndex) => {
      const cardContext = `${context} card ${cardIndex + 1}`;
      expectObject(cardValue, cardContext, [
        "id",
        "front",
        "back",
        "archived",
      ]);
      const id = expectIdentifier(cardValue.id, `${cardContext} id`);
      if (!cardIdPattern.test(id) || reservedIds.has(id)) {
        fail(`${cardContext} id must be a safe lowercase slug.`);
      }
      if (cardIds.has(id)) {
        fail(`${cardContext} reuses card id "${id}".`);
      }
      cardIds.add(id);
      if (cardValue.archived !== undefined && typeof cardValue.archived !== "boolean") {
        fail(`${cardContext} archived must be a boolean.`);
      }
      return {
        id,
        front: expectMarkdown(cardValue.front, `${cardContext} front`),
        back: expectMarkdown(cardValue.back, `${cardContext} back`),
        ...(cardValue.archived !== undefined
          ? { archived: cardValue.archived }
          : {}),
      };
    });

    return {
      chapter_id: chapterId,
      section_id: sectionId,
      trigger: validatedTrigger,
      cards,
    };
  });

  return { version: 1, course_id: courseId, deck, sections };
}

function isCheckedModuleBlock(
  block: BuiltCourse["chapters"][number]["blocks"][number],
): block is BuiltModuleBlock {
  return block.kind !== "prose" &&
    block.kind !== "prediction" &&
    block.kind !== "checkpoint" &&
    block.checkRevision !== undefined;
}

function expectIdentifier(value: unknown, context: string): string {
  const id = expectText(value, context);
  if (!cardIdPattern.test(id) || reservedIds.has(id)) {
    fail(`${context} must use lowercase letters, numbers, and hyphens.`);
  }
  return id;
}

function expectMarkdown(value: unknown, context: string): string {
  const markdown = expectText(value, context);
  if (
    !isWellFormedUnicode(markdown) ||
    markdown.includes("\u0000")
  ) {
    fail(`${context} must contain well-formed Markdown text.`);
  }
  return markdown;
}

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= value.length) return false;
      const following = value.charCodeAt(index + 1);
      if (following < 0xdc00 || following > 0xdfff) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function expectObject(
  value: unknown,
  context: string,
  allowedKeys: readonly string[],
): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(`${context} must be an object.`);
  }
  const unexpected = Object.keys(value).find((key) => !allowedKeys.includes(key));
  if (unexpected !== undefined) {
    fail(`${context} has unsupported field "${unexpected}".`);
  }
}

function expectArray(value: unknown, context: string): asserts value is unknown[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail(`${context} must be a non-empty array.`);
  }
}

function expectText(value: unknown, context: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    fail(`${context} must be a non-empty string.`);
  }
  return value;
}

function fail(message: string): never {
  throw new Error(message);
}
