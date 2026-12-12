import type {
  PagecraftBlock,
  PagecraftQueryResult,
  PagecraftSessionSnapshot,
} from "./session.ts";

export interface PagecraftResultViewOptions {
  element: HTMLElement;
  blockId: string;
  block: PagecraftBlock;
}

export interface MountedPagecraftResultView {
  describeResultForChat(): string;
  dispose(): void;
}

export function mountPagecraftResultView({
  element,
  blockId,
  block,
}: PagecraftResultViewOptions): MountedPagecraftResultView {
  const result = document.createElement("section");
  result.setAttribute("aria-label", `Pagecraft result ${blockId}`);
  result.setAttribute("aria-live", "polite");
  element.replaceChildren(result);

  const unsubscribe = block.subscribe((snapshot) => render(result, snapshot));
  let disposed = false;
  return {
    describeResultForChat() {
      return visibleText(result);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      if (result.parentElement === element) element.replaceChildren();
    },
  };
}

function visibleText(container: HTMLElement): string {
  return (container.innerText || container.textContent || "").trim();
}

function render(
  container: HTMLElement,
  snapshot: PagecraftSessionSnapshot,
): void {
  container.replaceChildren();
  if (snapshot.result) {
    if (snapshot.status !== "ready") {
      appendText(
        container,
        "Result status",
        "Previous query result. These page bytes are not current database state.",
      );
    }
    renderResult(container, snapshot.result);
  } else if (snapshot.notice)
    appendText(container, "Pagecraft session notice", snapshot.notice);
  else if (snapshot.status === "running" || snapshot.status === "starting") {
    container.textContent = "Running query…";
  } else if (snapshot.status === "disposed") {
    container.textContent = "Pagecraft session disposed.";
  } else {
    container.textContent = "Run a query to inspect the database.";
  }
  if (snapshot.error) appendText(container, "Pagecraft error", snapshot.error);
}

function renderResult(
  container: HTMLElement,
  result: PagecraftQueryResult,
): void {
  const message = document.createElement("p");
  message.textContent = result.message;
  container.append(message);
  if (result.ok) {
    appendText(
      container,
      "Pagecraft query work",
      `Query work — Heap pages: ${result.heapPages}`,
    );
  }

  if (result.rows.length === 0) {
    const empty = document.createElement("p");
    empty.textContent = "No rows";
    container.append(empty);
  } else {
    const table = document.createElement("table");
    const head = table.createTHead().insertRow();
    for (const label of ["id", "name"]) {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = label;
      head.append(cell);
    }
    const body = table.createTBody();
    for (const row of result.rows) {
      const tr = body.insertRow();
      const id = tr.insertCell();
      id.textContent = String(row.id);
      const name = tr.insertCell();
      name.textContent = row.name;
    }
    container.append(table);
  }

  renderPageInspection(container, result.pages);
}

function renderPageInspection(
  container: HTMLElement,
  pages: PagecraftQueryResult["pages"],
): void {
  if (!pages) {
    appendText(
      container,
      "Page byte inspection",
      "This engine result did not include page bytes.",
    );
    return;
  }

  const region = document.createElement("section");
  region.classList.add("module-result-inspection");
  region.setAttribute("aria-label", "Pagecraft page inspection");
  appendText(
    region,
    "Database pages available to inspect",
    `Database pages available to inspect: ${pages.length}`,
  );

  if (pages.length === 0) {
    appendText(
      region,
      "Page byte inspection",
      "No Pagecraft page bytes were returned for this result.",
    );
    container.append(region);
    return;
  }

  const label = document.createElement("label");
  label.textContent = "Page";
  const chooser = document.createElement("select");
  chooser.setAttribute("aria-label", "Page");
  for (let index = 0; index < pages.length; index += 1) {
    const option = document.createElement("option");
    option.value = String(index);
    option.textContent = `Page ${index + 1}`;
    chooser.append(option);
  }
  label.append(chooser);
  region.append(label);

  const details = document.createElement("div");
  region.append(details);
  const renderSelection = () => {
    const index = chooser.selectedIndex;
    const page = pages[index];
    if (!page) return;
    details.replaceChildren();
    appendText(
      details,
      "Selected page",
      `Page ${index + 1} of ${pages.length}`,
    );
    appendText(details, "Page lower boundary", `Lower: ${page.lower}`);
    appendText(details, "Page upper boundary", `Upper: ${page.upper}`);
    appendText(details, "Page slot count", `Slots: ${page.slots}`);
    const bytes = document.createElement("pre");
    bytes.classList.add("module-result-byte-grid");
    bytes.setAttribute("aria-label", "Page bytes by offset");
    bytes.tabIndex = 0;
    bytes.style.boxSizing = "border-box";
    bytes.style.maxWidth = "100%";
    bytes.style.minWidth = "0";
    bytes.style.overflowX = "auto";
    bytes.style.width = "100%";
    bytes.textContent = formatPageBytes(page.bytes);
    bytes.addEventListener("keydown", (event) => {
      if (
        event.target !== bytes ||
        (event.key !== "ArrowRight" && event.key !== "ArrowLeft") ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      const maximum = bytes.scrollWidth - bytes.clientWidth;
      if (maximum <= 0) return;
      event.preventDefault();
      const direction = event.key === "ArrowRight" ? 1 : -1;
      const step = Math.max(32, Math.floor(bytes.clientWidth / 4));
      bytes.scrollLeft = Math.max(
        0,
        Math.min(maximum, bytes.scrollLeft + direction * step),
      );
    });
    details.append(bytes);
  };
  chooser.addEventListener("change", renderSelection);
  renderSelection();
  container.append(region);
}

function formatPageBytes(bytes: readonly number[]): string {
  const lines: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 16) {
    const address = `0x${offset.toString(16).toUpperCase().padStart(4, "0")}`;
    const values = bytes
      .slice(offset, offset + 16)
      .map((byte) => byte.toString(16).toUpperCase().padStart(2, "0"))
      .join(" ");
    lines.push(`${address}  ${values}`);
  }
  return lines.join("\n");
}

function appendText(
  container: HTMLElement,
  label: string,
  value: string,
): void {
  const line = document.createElement("p");
  line.setAttribute("aria-label", label);
  line.textContent = value;
  container.append(line);
}
