import type { BackupGuidanceReveal } from "../progress/backup.ts";

export type GuidanceRevealWrite = { hintId: string } | { solutionViewed: true };

export interface GuidanceRevealProgressStatus {
  reveal: BackupGuidanceReveal | undefined;
  pendingCount: number;
  savesInFlight: number;
}

interface GuidanceRevealProgressOptions {
  blockId: string;
  guidanceRevision: number;
  persist(reveal: GuidanceRevealWrite): Promise<unknown>;
  onChange?(status: GuidanceRevealProgressStatus): void;
}

export class GuidanceRevealProgress {
  private readonly viewedHints = new Set<string>();
  private readonly durableHints = new Set<string>();
  private solutionViewed = false;
  private solutionDurable = false;
  private savesInFlight = 0;
  private readonly listeners = new Set<
    (status: GuidanceRevealProgressStatus) => void
  >();
  private readonly options: GuidanceRevealProgressOptions;

  constructor(options: GuidanceRevealProgressOptions) {
    this.options = options;
  }

  get status(): GuidanceRevealProgressStatus {
    const hintIds = [...this.viewedHints].sort();
    return {
      reveal:
        hintIds.length === 0 && !this.solutionViewed
          ? undefined
          : {
              blockId: this.options.blockId,
              guidanceRevision: this.options.guidanceRevision,
              hintIds,
              solutionViewed: this.solutionViewed,
            },
      pendingCount: this.pendingWrites().length,
      savesInFlight: this.savesInFlight,
    };
  }

  subscribe(
    listener: (status: GuidanceRevealProgressStatus) => void,
  ): () => void {
    this.listeners.add(listener);
    listener(this.status);
    return () => this.listeners.delete(listener);
  }

  hydrate(
    saved: {
      hintIds: readonly string[];
      solutionViewed: boolean;
    } | null,
  ): void {
    if (saved) {
      for (const hintId of saved.hintIds) {
        this.viewedHints.add(hintId);
        this.durableHints.add(hintId);
      }
      if (saved.solutionViewed) {
        this.solutionViewed = true;
        this.solutionDurable = true;
      }
    }
    this.notify();
  }

  revealHint(hintId: string): void {
    this.viewedHints.add(hintId);
    this.persistPending();
  }

  revealSolution(): void {
    this.solutionViewed = true;
    this.persistPending();
  }

  private pendingWrites(): GuidanceRevealWrite[] {
    return [
      ...[...this.viewedHints]
        .filter((hintId) => !this.durableHints.has(hintId))
        .map((hintId) => ({ hintId })),
      ...(this.solutionViewed && !this.solutionDurable
        ? [{ solutionViewed: true as const }]
        : []),
    ];
  }

  private persistPending(): void {
    const pending = this.pendingWrites();
    if (pending.length === 0) {
      this.notify();
      return;
    }
    for (const reveal of pending) {
      this.savesInFlight += 1;
      void Promise.resolve()
        .then(() => this.options.persist(reveal))
        .then(() => {
          if ("hintId" in reveal) this.durableHints.add(reveal.hintId);
          else this.solutionDurable = true;
        })
        .catch(() => undefined)
        .finally(() => {
          this.savesInFlight -= 1;
          this.notify();
        });
    }
    this.notify();
  }

  private notify(): void {
    const status = this.status;
    this.options.onChange?.(status);
    for (const listener of this.listeners) listener(status);
  }
}
