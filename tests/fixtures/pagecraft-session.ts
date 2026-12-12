import {
  createPagecraftCourse,
  mountPagecraftResultView,
  PAGECRAFT_ENGINE_DIGEST,
} from "../../src/modules/pagecraft/index.ts";

const course = createPagecraftCourse();
const seed = [{ id: 7, name: "Ada" }];
const lab = course.attach({ sessionId: "lab", lifetime: "course", seed });
const peer = course.attach({ sessionId: "lab", lifetime: "course", seed });
const other = course.attach({ sessionId: "other", lifetime: "course", seed });
const peerResultElement = document.getElementById("peer-result");
if (!peerResultElement) throw new Error("Missing peer result mount.");
const peerResultView = mountPagecraftResultView({
  element: peerResultElement,
  blockId: "peer",
  block: peer,
});
let remounted: typeof lab | undefined;
let formerEvents = 0;
const settledRuns: unknown[] = [];
const replacementOutcomes: { kind: string; message?: string }[] = [];
const observerNotices: string[] = [];
const observerReleases: (() => void)[] = [];
const observerStatuses: string[] = [];
let observerTransition: Promise<void> = Promise.resolve();
const disposedObserverNotices: string[] = [];
const bundledEngine = {
  digest: PAGECRAFT_ENGINE_DIGEST,
  async loadBytes() {
    const response = await fetch("/pagecraft.wasm");
    if (!response.ok) throw new Error("Pagecraft test asset unavailable.");
    return new Uint8Array(await response.arrayBuffer());
  },
};
let variantEngine: typeof bundledEngine | undefined;
lab.subscribe(() => {
  formerEvents += 1;
});

function startRun(block: typeof lab, source: string): void {
  void Promise.resolve(block.runtime.run?.({ source })).then(
    (result) => settledRuns.push(result),
    (error) => settledRuns.push({ kind: "exception", details: String(error) }),
  );
}

(window as unknown as { pagecraftSession: unknown }).pagecraftSession = {
  runLab: (source: string) => lab.runtime.run?.({ source }),
  runPeer: (source: string) => peer.runtime.run?.({ source }),
  runOther: (source: string) => other.runtime.run?.({ source }),
  startLab: (source: string) => startRun(lab, source),
  startPeer: (source: string) => startRun(peer, source),
  settledRuns: () => settledRuns,
  stopLab: () => peer.stop(),
  replaceBundled: () => peer.replaceEngine(bundledEngine),
  startBundledReplacement: () => {
    void Promise.resolve()
      .then(() => peer.replaceEngine(bundledEngine))
      .then(
        () => replacementOutcomes.push({ kind: "success" }),
        (error) =>
          replacementOutcomes.push({ kind: "failure", message: String(error) }),
      );
  },
  replacementOutcomes: () => replacementOutcomes,
  installThrowingObserver: () => {
    let armed = false;
    observerReleases.push(
      lab.subscribe((snapshot) => {
        if (armed && snapshot.notice)
          throw new Error("Synthetic Pagecraft observer failure.");
      }),
    );
    observerReleases.push(
      peer.subscribe((snapshot) => {
        if (armed && snapshot.notice) observerNotices.push(snapshot.notice);
      }),
    );
    armed = true;
  },
  observerNotices: () => observerNotices,
  installTransitionOnRunningObserver: (kind: "stop" | "reset") => {
    let armed = false;
    let triggered = false;
    observerReleases.push(
      lab.subscribe((snapshot) => {
        if (!armed || triggered || snapshot.status !== "running") return;
        triggered = true;
        if (kind === "stop") peer.stop();
        else observerTransition = peer.reset();
      }),
    );
    observerReleases.push(
      peer.subscribe((snapshot) => {
        if (armed) observerStatuses.push(snapshot.status);
      }),
    );
    armed = true;
  },
  observerStatuses: () => observerStatuses,
  awaitObserverTransition: () => observerTransition,
  installDisposingObserver: () => {
    let armed = false;
    observerReleases.push(
      lab.subscribe((snapshot) => {
        if (armed && snapshot.notice) peer.dispose();
      }),
    );
    observerReleases.push(
      peer.subscribe((snapshot) => {
        if (armed && snapshot.notice)
          disposedObserverNotices.push(snapshot.notice);
      }),
    );
    armed = true;
  },
  disposedObserverNotices: () => disposedObserverNotices,
  stopViaLab: () => lab.stop(),
  resetViaLab: () => lab.reset(),
  replaceViaLab: () => lab.replaceEngine(bundledEngine),
  replaceMissingExports: async () => {
    const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const digest = Array.from(new Uint8Array(hash), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    return peer.replaceEngine({ digest, loadBytes: async () => bytes });
  },
  replaceCompatibleVariant: async () => {
    const original = await bundledEngine.loadBytes();
    const customSection = new Uint8Array([0, 5, 4, 116, 101, 115, 116]);
    const bytes = new Uint8Array(original.length + customSection.length);
    bytes.set(original);
    bytes.set(customSection, original.length);
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const digest = Array.from(new Uint8Array(hash), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    variantEngine = { digest, loadBytes: async () => bytes };
    await peer.replaceEngine(variantEngine);
    return digest;
  },
  attachOldEngine: () => {
    const attached = course.attach({
      sessionId: "lab",
      lifetime: "course",
      seed,
      engine: bundledEngine,
    });
    attached.dispose();
  },
  attachVariantEngine: () => {
    if (!variantEngine) throw new Error("No compatible variant installed.");
    const attached = course.attach({
      sessionId: "lab",
      lifetime: "course",
      seed,
      engine: variantEngine,
    });
    attached.dispose();
  },
  attachDuplicateSeed: () =>
    course.attach({
      sessionId: "invalid-seed",
      lifetime: "course",
      seed: [
        { id: 7, name: "Ada" },
        { id: 7, name: "Lin" },
      ],
    }),
  probeOutputLimit: async (asset: { bytes: number[]; digest: string }) => {
    const isolated = createPagecraftCourse();
    const block = isolated.attach({
      sessionId: "overflow",
      lifetime: "course",
      seed: [],
      engine: {
        digest: asset.digest,
        loadBytes: async () => Uint8Array.from(asset.bytes),
      },
    });
    try {
      const active = block.runtime.run?.({ source: "SELECT * FROM users" });
      const queued = block.runtime.run?.({ source: "SELECT * FROM users" });
      const settled = await Promise.all([active, queued]);
      const snapshot = block.getSnapshot();
      const afterLoss = await block.runtime.run?.({
        source: "SELECT * FROM users",
      });
      return { settled, snapshot, afterLoss };
    } finally {
      isolated.dispose();
    }
  },
  releaseLab: () => {
    lab.dispose();
    return formerEvents;
  },
  formerEvents: () => formerEvents,
  remountLab: () => {
    remounted = course.attach({ sessionId: "lab", lifetime: "course", seed });
  },
  runRemounted: (source: string) => remounted?.runtime.run?.({ source }),
  resetLab: () => peer.reset(),
  peerSnapshot: () => peer.getSnapshot(),
  conflictingSeed: () =>
    course.attach({
      sessionId: "lab",
      lifetime: "course",
      seed: [{ id: 9, name: "Zoe" }],
    }),
  dispose: () => {
    observerReleases.forEach((release) => release());
    peerResultView.dispose();
    course.dispose();
  },
};
