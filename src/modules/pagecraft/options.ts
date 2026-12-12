import {
  validatePagecraftSeed,
  type PagecraftRow,
} from "./session.ts";

export interface PagecraftRuntimeOptions {
  sessionId: string;
  lifetime: "course" | "block";
  seed: readonly PagecraftRow[];
}

export function validatePagecraftRuntimeOptions(
  value: unknown,
): PagecraftRuntimeOptions {
  if (!isRecord(value)) {
    throw new TypeError("Pagecraft runtimeOptions must be an object.");
  }
  const unexpected = Object.keys(value).find(
    (key) => !["sessionId", "lifetime", "seed"].includes(key),
  );
  if (unexpected) {
    throw new TypeError(`Unknown Pagecraft runtime option: ${unexpected}.`);
  }
  if (typeof value.sessionId !== "string" || value.sessionId.trim() === "") {
    throw new TypeError("Pagecraft sessionId must be a non-empty string.");
  }
  if (value.lifetime !== "course" && value.lifetime !== "block") {
    throw new TypeError("Pagecraft lifetime must be 'course' or 'block'.");
  }
  return {
    sessionId: value.sessionId,
    lifetime: value.lifetime,
    seed: validatePagecraftSeed(value.seed),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
