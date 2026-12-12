import type {
  CompanionCatalog,
  CompanionCatalogMetadata,
  CompanionSection,
  CompanionSectionMetadata,
} from "./companionCatalog.ts";

const pilotCourse = "pagecraft-row-codec";
const pilotSection = "codec-exercise";
const pilotDeckId = "tutorial-pagecraft-row-codec";
const deliveryPath = "/api/srs/tutorial-companions";
const pendingStorageKey = "tutorial-workbench.flash-companions.pending.v1";
const pendingEventIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

interface PendingEvent {
  course_id: string;
  section_id: string;
  origin?: string;
}

type ReaderCatalog = CompanionCatalog | CompanionCatalogMetadata;
type ReaderSection = CompanionSection | CompanionSectionMetadata;
type CompanionUnlock = (() => void) & {
  invalidateCurrentSource?: () => void;
};

function privateScheme(origin: URL): "https:" | "http:" | undefined {
  if (origin.protocol === "https:" && origin.hostname.endsWith(".ts.net"))
    return "https:";
  if (
    origin.protocol === "http:" &&
    ["127.0.0.1", "localhost"].includes(origin.hostname)
  )
    return "http:";
}

function parseFlashOrigin(raw: string, scheme: string): URL | undefined {
  let configuration: unknown;
  try {
    configuration = JSON.parse(raw);
  } catch {
    return;
  }
  if (
    !configuration ||
    typeof configuration !== "object" ||
    Array.isArray(configuration) ||
    !("flashMeOrigin" in configuration) ||
    typeof configuration.flashMeOrigin !== "string"
  ) {
    return;
  }
  const destination = URL.parse(configuration.flashMeOrigin);
  if (
    destination?.origin === configuration.flashMeOrigin &&
    privateScheme(destination) === scheme
  ) {
    return destination;
  }
}

function isTransientStatus(status: number): boolean {
  return [408, 429, 500, 502, 503, 504].includes(status);
}

export function mountCompanionActions(
  host: HTMLElement,
  courseId: string,
  blockId: string,
  catalog: ReaderCatalog | undefined,
  flashCompanionsEnabled: boolean,
): CompanionUnlock | undefined {
  const authoredSection = catalog?.course_id === courseId
    ? catalog.sections.find((section) => section.section_id === blockId)
    : undefined;

  if (authoredSection && catalog) {
    if (flashCompanionsEnabled) {
      if (!privateScheme(new URL(location.href))) return;
      return mountPrivateCompanionActions(host, {
        courseId,
        sectionId: blockId,
        trigger: authoredSection.trigger,
        deckId: `tutorial-${courseId}`,
        dueFragment: `#deck=tutorial-${courseId}`,
        deckName: catalog?.deck ?? courseId,
        legacy: false,
      });
    }
    if (hasCards(authoredSection)) {
      return mountOfflineCompanionActions(
        host,
        courseId,
        catalog.deck,
        authoredSection,
      );
    }
    return;
  }

  if (
    flashCompanionsEnabled &&
    courseId === pilotCourse &&
    blockId === pilotSection &&
    privateScheme(new URL(location.href))
  ) {
    return mountPrivateCompanionActions(host, {
      courseId: pilotCourse,
      sectionId: pilotSection,
      trigger: "check",
      deckId: pilotDeckId,
      dueFragment: "",
      deckName: "Pagecraft: row bytes",
      legacy: true,
    });
  }
}

function hasCards(section: ReaderSection): section is CompanionSection {
  return "cards" in section && Array.isArray(section.cards);
}

function mountOfflineCompanionActions(
  host: HTMLElement,
  courseId: string,
  deck: string,
  section: CompanionSection,
): CompanionUnlock | undefined {
  const actions = document.createElement("div");
  actions.className = "companion-actions";
  const status = createStatus();
  const download = createButton(
    section.trigger === "manual"
      ? "I finished this section"
      : "Download companion cards",
  );
  download.hidden = section.trigger === "check";
  let eligible = section.trigger !== "check";
  download.addEventListener("click", () => {
    if (!eligible) return;
    downloadCompanionGroup(courseId, deck, section);
    status.textContent =
      "Downloaded this section's companion cards for manual import.";
  });
  actions.append(status, download);
  host.append(actions);

  if (section.trigger === "check") {
    return Object.assign(
      () => {
        eligible = true;
        download.hidden = false;
        status.textContent =
          "Current Check passed. Download this section's cards when you're ready.";
      },
      {
        invalidateCurrentSource() {
          eligible = false;
          download.hidden = true;
          status.textContent = "";
        },
      },
    );
  }
}

interface PrivateCompanionOptions {
  courseId: string;
  sectionId: string;
  trigger: "check" | "manual";
  deckId: string;
  dueFragment: string;
  deckName: string;
  legacy: boolean;
}

function mountPrivateCompanionActions(
  host: HTMLElement,
  options: PrivateCompanionOptions,
): (() => void) | undefined {
  const actions = document.createElement("div");
  actions.className = "companion-actions";
  const status = createStatus();
  const confirm = options.trigger === "manual"
    ? createButton("I finished this section")
    : undefined;
  const retry = createButton("Retry companion cards");
  retry.hidden = true;
  actions.append(status);
  if (confirm) actions.append(confirm);
  actions.append(retry);
  host.append(actions);

  let requestPending = false;
  let settled = false;
  const event = {
    course_id: options.courseId,
    section_id: options.sectionId,
  };
  const stored = findPendingEvent(event);
  if (stored.error) {
    status.textContent = stored.error;
  } else if (stored.event) {
    if (confirm) confirm.hidden = true;
    status.textContent =
      "MiniFlash companion cards are waiting for a retry. Your progress is unchanged.";
    retry.hidden = false;
  }

  async function deliver(): Promise<void> {
    if (requestPending || settled) return;
    requestPending = true;
    retry.hidden = true;
    if (confirm) {
      confirm.disabled = true;
      confirm.hidden = true;
    }
    status.textContent = "Unlocking MiniFlash companion cards…";

    if (!savePendingEvent(event)) {
      status.textContent = storageRecoveryMessage(options.trigger);
      retry.hidden = false;
      requestPending = false;
      if (confirm) {
        confirm.disabled = false;
        confirm.hidden = false;
      }
      return;
    }

    const scheme = privateScheme(new URL(location.href));
    const signal = AbortSignal.timeout(5000);
    try {
      const configuration = await fetch("./flash-companions.json", {
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        signal,
      });
      if (!configuration.ok) {
        if (isTransientStatus(configuration.status)) throw new Error();
        showInvalidConfiguration();
        return;
      }
      const destination = parseFlashOrigin(await configuration.text(), scheme ?? "");
      if (!destination) {
        showInvalidConfiguration();
        return;
      }
      const expectedOrigin = findPendingEvent(event);
      if (expectedOrigin.error) {
        status.textContent = expectedOrigin.error;
        retry.hidden = false;
        if (confirm) confirm.hidden = false;
        return;
      }
      if (
        expectedOrigin.event?.origin !== undefined &&
        expectedOrigin.event.origin !== destination.origin
      ) {
        showInvalidConfiguration();
        return;
      }
      if (!savePendingEvent(event, destination.origin)) {
        status.textContent = storageRecoveryMessage();
        retry.hidden = false;
        if (confirm) confirm.hidden = false;
        return;
      }

      const response = await fetch(new URL(deliveryPath, destination), {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(event),
        signal,
      });
      if (response.status === 409) {
        clearPendingEvent(event);
        status.textContent = collisionMessage(options.trigger);
        settled = true;
        return;
      }
      if (!response.ok) {
        if (isTransientStatus(response.status)) throw new Error();
        clearPendingEvent(event);
        status.textContent = rejectedMessage(options.trigger);
        return;
      }

      const receipt = await response.json();
      if (
        receipt?.deck_id !== options.deckId ||
        typeof receipt.unlocked !== "boolean"
      ) {
        throw new Error();
      }
      const link = document.createElement("a");
      link.href = new URL(`/due${options.dueFragment}`, destination).href;
      link.textContent = "Open Due Today";
      status.replaceChildren(
        `${options.deckName} is ready in MiniFlash. `,
        link,
      );
      if (!clearPendingEvent(event)) {
        status.append(
          " Browser storage could not clear the saved retry; retrying later will not change your reviews.",
        );
      }
      settled = true;
    } catch {
      status.textContent = transientFailureMessage(options.trigger);
      retry.hidden = false;
    } finally {
      requestPending = false;
      if (confirm && !settled && retry.hidden) {
        confirm.disabled = false;
        confirm.hidden = false;
      }
    }
  }

  function showInvalidConfiguration(): void {
    const cleared = clearPendingEvent(event);
    const recovery = cleared
      ? " After correcting it, re-run Check or confirm this section again."
      : " Clear this section's saved retry from browser site storage before sending again.";
    status.textContent =
      `${invalidConfigurationMessage(options.trigger)}${recovery}`;
    retry.hidden = true;
    if (confirm) {
      confirm.disabled = false;
      confirm.hidden = false;
    }
  }

  confirm?.addEventListener("click", () => {
    void deliver();
  });
  retry.addEventListener("click", () => {
    void deliver();
  });

  return options.trigger === "check" ? () => void deliver() : undefined;
}

function createStatus(): HTMLParagraphElement {
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  return status;
}

function createButton(label: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  return button;
}

function downloadCompanionGroup(
  courseId: string,
  deck: string,
  section: CompanionSection,
): void {
  const output = {
    deck_id: `offline-${courseId}`,
    deck,
    cards: section.cards.map(({ id, front, back, archived }) => ({
      id,
      front,
      back,
      ...(archived === undefined ? {} : { archived }),
    })),
  };
  const blob = new Blob([`${JSON.stringify(output, null, 2)}\n`], {
    type: "application/json;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `offline-${courseId}-${section.section_id}.json`;
  link.hidden = true;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function findPendingEvent(event: Pick<PendingEvent, "course_id" | "section_id">): {
  event?: PendingEvent;
  error?: string;
} {
  const key = pendingStorageKeyFor(event);
  let source: string | null;
  try {
    source = localStorage.getItem(key);
  } catch {
    return { error: storageRecoveryMessage() };
  }
  if (source === null) return {};
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return { error: storageRecoveryMessage() };
  }
  if (
    !isPendingEvent(value) ||
    value.course_id !== event.course_id ||
    value.section_id !== event.section_id
  ) {
    return { error: storageRecoveryMessage() };
  }
  return { event: value };
}

function pendingStorageKeyFor(
  event: Pick<PendingEvent, "course_id" | "section_id">,
): string {
  return `${pendingStorageKey}.${event.course_id}.${event.section_id}`;
}

function isPendingEvent(value: unknown): value is PendingEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  return (
    Object.keys(event).every((key) => ["course_id", "section_id", "origin"].includes(key)) &&
    typeof event.course_id === "string" &&
    pendingEventIdPattern.test(event.course_id) &&
    typeof event.section_id === "string" &&
    pendingEventIdPattern.test(event.section_id) &&
    (event.origin === undefined || isPrivateOrigin(event.origin))
  );
}

function isPrivateOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = URL.parse(value);
  return parsed?.origin === value && privateScheme(parsed) !== undefined;
}

function savePendingEvent(
  event: Pick<PendingEvent, "course_id" | "section_id">,
  origin?: string,
): boolean {
  const previous = findPendingEvent(event);
  if (previous.error) return false;
  const next: PendingEvent = {
    ...event,
    ...((origin ?? previous.event?.origin)
      ? { origin: origin ?? previous.event?.origin }
      : {}),
  };
  try {
    localStorage.setItem(pendingStorageKeyFor(event), JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

function clearPendingEvent(
  event: Pick<PendingEvent, "course_id" | "section_id">,
): boolean {
  const pending = findPendingEvent(event);
  if (pending.error) return false;
  try {
    localStorage.removeItem(pendingStorageKeyFor(event));
    return true;
  } catch {
    return false;
  }
}

function storageRecoveryMessage(trigger?: "check" | "manual"): string {
  const recovery =
    "This browser cannot access the private reader's saved retry storage. Enable site storage for this origin, then retry.";
  if (trigger === "check") return `${recovery} Your Check still passed.`;
  if (trigger === "manual") {
    return `${recovery} Your section completion remains confirmed.`;
  }
  return `${recovery} No companion completion was sent.`;
}

function invalidConfigurationMessage(trigger: "check" | "manual"): string {
  const setup =
    "MiniFlash companion configuration is missing or invalid. Check the private reader setup.";
  return trigger === "check"
    ? `${setup} Your Check still passed.`
    : `${setup} Your section completion remains confirmed.`;
}

function transientFailureMessage(trigger: "check" | "manual"): string {
  return trigger === "check"
    ? "Could not unlock MiniFlash companion cards. Your Check still passed."
    : "Could not unlock MiniFlash companion cards. Your section completion remains confirmed.";
}

function collisionMessage(trigger: "check" | "manual"): string {
  const prefix =
    "A MiniFlash deck already uses the companion deck ID. Your existing deck was left unchanged.";
  return trigger === "check"
    ? `${prefix} Your Check still passed.`
    : `${prefix} Your section completion remains confirmed.`;
}

function rejectedMessage(trigger: "check" | "manual"): string {
  const prefix =
    "MiniFlash did not accept companion cards from this reader. Check the private integration settings.";
  return trigger === "check"
    ? `${prefix} Your Check still passed.`
    : `${prefix} Your section completion remains confirmed.`;
}
