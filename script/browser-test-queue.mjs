import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
const signalHandlers = new Map();
const sleepers = new Set();

let requestedSignal = null;
let ownedLock = false;
let lockDirectory;
let lockOwnerPath;
let lockOwnerToken;
let childPid;
let groupStopPromise;

function wakeSleepers() {
  for (const wake of sleepers) wake();
}

function sleep(milliseconds) {
  return new Promise((resolveSleep) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      sleepers.delete(finish);
      resolveSleep();
    };
    const timer = setTimeout(finish, milliseconds);
    sleepers.add(finish);
  });
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

function processGroupExists(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

async function stopProcessGroup(pid, signal) {
  signalGroup(pid, signal);
  const graceDeadline = Date.now() + 1000;

  while (processGroupExists(pid) && Date.now() < graceDeadline) {
    await sleep(25);
  }

  if (processGroupExists(pid)) signalGroup(pid, "SIGKILL");
  while (processGroupExists(pid)) await sleep(25);
}

function requestProcessGroupStop(signal) {
  if (!childPid) return Promise.resolve();
  if (groupStopPromise) {
    signalGroup(childPid, "SIGKILL");
    return groupStopPromise;
  }
  groupStopPromise = stopProcessGroup(childPid, signal);
  return groupStopPromise;
}

function onSignal(signal) {
  if (requestedSignal) {
    try {
      if (childPid) signalGroup(childPid, "SIGKILL");
    } catch (error) {
      console.error(`Could not stop the browser process group: ${error.message}`);
    }
    wakeSleepers();
    return;
  }

  requestedSignal = signal;
  if (childPid) {
    try {
      requestProcessGroupStop(signal).catch((error) => {
        console.error(`Could not stop the browser process group: ${error.message}`);
      });
    } catch (error) {
      console.error(`Could not stop the browser process group: ${error.message}`);
    }
  }
  wakeSleepers();
}

// SIGKILL cannot run cleanup; a force-killed owner leaves a stale lock until manually removed.
for (const signal of signals) {
  const handler = () => onSignal(signal);
  signalHandlers.set(signal, handler);
  process.on(signal, handler);
}

function exitWithSignal(signal) {
  for (const [name, handler] of signalHandlers) {
    process.removeListener(name, handler);
  }
  process.kill(process.pid, signal);
}

function readIntegerSetting(name, fallback, { allowZero = false } = {}) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a ${allowZero ? "nonnegative" : "positive"} integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || (!allowZero && value === 0)) {
    throw new Error(`${name} must be a ${allowZero ? "nonnegative" : "positive"} integer`);
  }
  return value;
}

function commandInvocation() {
  const args = process.argv.slice(2);
  if (args[0] !== "--" || !args[1]) {
    throw new Error("usage: node script/browser-test-queue.mjs -- <command> [args]");
  }
  return { command: args[1], args: args.slice(2) };
}

async function acquireLock() {
  const queueDirectory = resolve(process.env.BROWSER_TEST_QUEUE_DIR ?? ".local/browser-test-queue");
  lockDirectory = join(queueDirectory, "browser-test.lock");
  lockOwnerPath = join(lockDirectory, "owner");
  lockOwnerToken = `${process.pid}:${randomUUID()}`;
  const timeoutMs = readIntegerSetting("BROWSER_TEST_QUEUE_TIMEOUT_MS", 10 * 60 * 1000, { allowZero: true });
  const reportMs = readIntegerSetting("BROWSER_TEST_QUEUE_REPORT_MS", 30 * 1000);
  const startedAt = Date.now();
  let nextReportAt = startedAt + reportMs;
  let announcedWait = false;

  await mkdir(queueDirectory, { recursive: true });

  while (!requestedSignal) {
    const waitElapsedMs = Date.now() - startedAt;
    if (announcedWait && waitElapsedMs >= timeoutMs) {
      console.error(`Browser test queue timeout after ${waitElapsedMs} ms; setup failed and tests were not started.`);
      return false;
    }

    try {
      await mkdir(lockDirectory);
      ownedLock = true;
      await writeFile(lockOwnerPath, lockOwnerToken, { flag: "wx" });
      const waitedMs = Date.now() - startedAt;
      if (announcedWait && !requestedSignal && waitedMs >= timeoutMs) {
        await releaseLock();
        console.error(`Browser test queue timeout after ${waitedMs} ms; setup failed and tests were not started.`);
        return false;
      }
      if (announcedWait && !requestedSignal) {
        console.error(`Browser test queue wait: ${waitedMs} ms; starting tests.`);
      }
      return true;
    } catch (error) {
      if (ownedLock) throw error;
      if (error.code !== "EEXIST") throw error;
    }

    const now = Date.now();
    const elapsedMs = now - startedAt;
    if (!announcedWait) {
      console.error(`Browser tests have not started; waiting in the browser queue (${elapsedMs} ms elapsed).`);
      announcedWait = true;
    }
    if (elapsedMs >= timeoutMs) {
      console.error(`Browser test queue timeout after ${elapsedMs} ms; setup failed and tests were not started.`);
      return false;
    }
    if (now >= nextReportAt) {
      console.error(`Browser test queue wait: ${elapsedMs} ms; tests have not started.`);
      nextReportAt = now + reportMs;
    }

    const untilDeadline = timeoutMs - elapsedMs;
    const untilReport = Math.max(1, nextReportAt - now);
    await sleep(Math.min(50, untilDeadline, untilReport));
  }

  return false;
}

async function releaseLock() {
  if (!ownedLock) return;

  let currentOwner;
  try {
    currentOwner = await readFile(lockOwnerPath, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  if (currentOwner !== undefined && currentOwner !== lockOwnerToken) {
    ownedLock = false;
    console.error("Browser test queue lock ownership changed; leaving the lock untouched.");
    return;
  }

  if (currentOwner !== undefined) await unlink(lockOwnerPath);
  try {
    await rmdir(lockDirectory);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  ownedLock = false;
}

function waitForChild(child) {
  return new Promise((resolveChild) => {
    let spawnError;
    child.once("error", (error) => {
      spawnError = error;
    });
    child.once("close", (code, signal) => {
      resolveChild({ code, signal, error: spawnError });
    });
  });
}

async function runCommand(command, args) {
  const localBrowsers = resolve(".local/playwright-browsers");
  const env = { ...process.env };
  if (!env.PLAYWRIGHT_BROWSERS_PATH && existsSync(localBrowsers)) {
    env.PLAYWRIGHT_BROWSERS_PATH = localBrowsers;
  }
  const child = spawn(command, args, {
    detached: true,
    env,
    stdio: "inherit",
  });
  childPid = child.pid;

  const outcome = await waitForChild(child);
  if (requestedSignal) {
    await requestProcessGroupStop(requestedSignal);
  } else if (childPid && processGroupExists(childPid)) {
    await requestProcessGroupStop("SIGTERM");
  }
  return outcome;
}

async function main() {
  let exitCode = 0;

  try {
    const { command, args } = commandInvocation();
    const acquired = await acquireLock();
    if (!acquired) {
      if (!requestedSignal) exitCode = 1;
    } else if (!requestedSignal) {
      const outcome = await runCommand(command, args);
      if (outcome.error) {
        console.error(`Could not start browser command: ${outcome.error.message}`);
        exitCode = 1;
      } else if (outcome.signal) {
        requestedSignal ??= outcome.signal;
      } else {
        exitCode = outcome.code ?? 1;
      }
    }
  } catch (error) {
    console.error(`Browser test queue failed: ${error.message}`);
    exitCode = 1;
  } finally {
    try {
      await releaseLock();
    } catch (error) {
      console.error(`Could not release browser test queue lock: ${error.message}`);
      exitCode = 1;
    }
  }

  if (requestedSignal) exitWithSignal(requestedSignal);
  process.exitCode = exitCode;
}

main();
