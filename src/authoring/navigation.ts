import type { WorkbenchDepartureReceipt } from "../workbench/types.ts";

export interface ChapterDepartureEntry {
  prepareDeparture(): Promise<WorkbenchDepartureReceipt>;
  dispose(): void;
}

export async function departChapter(
  entries: readonly ChapterDepartureEntry[],
  shouldProceed: () => boolean = () => true,
): Promise<boolean> {
  let receipts = await Promise.all(
    entries.map((entry) => entry.prepareDeparture()),
  );
  while (true) {
    if (!shouldProceed()) return false;
    if (receipts.some((receipt) => receipt.status === "unavailable"))
      return false;
    const stale = receipts.flatMap((receipt, index) =>
      isCurrent(receipt) ? [] : [index],
    );
    if (stale.length === 0) {
      if (!shouldProceed()) return false;
      for (const entry of entries) entry.dispose();
      return true;
    }
    const refreshed = await Promise.all(
      stale.map((index) => entries[index].prepareDeparture()),
    );
    if (!shouldProceed()) return false;
    for (let position = 0; position < stale.length; position += 1) {
      receipts[stale[position]] = refreshed[position];
    }
  }
}

function isCurrent(receipt: WorkbenchDepartureReceipt): boolean {
  try {
    return receipt.isCurrent();
  } catch {
    return false;
  }
}
