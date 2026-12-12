import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { relative, resolve, sep } from "node:path";
import { createCodexLessonAnswer } from "./codexAnswer.mjs";
import { createLessonChatHandler } from "./privateService.mjs";

const defaultPort = 18402;
const defaultConfigPath = ".local/lesson-chat/config.json";
const courseIdPattern = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function isPrivateConfigPath(configPath) {
  const privateRoot = resolve(process.cwd(), ".local", "lesson-chat");
  const resolvedConfigPath = resolve(process.cwd(), configPath);
  const pathFromPrivateRoot = relative(privateRoot, resolvedConfigPath);
  return pathFromPrivateRoot !== "" && !pathFromPrivateRoot.startsWith(`..${sep}`) && pathFromPrivateRoot !== "..";
}

function validateConfiguration(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !["allowedHost", "allowedOrigin", "allowedCourseIds"].every((key) => Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !["allowedHost", "allowedOrigin", "allowedCourseIds", "port"].includes(key))
  ) {
    throw new Error("Invalid private chat configuration.");
  }

  if (
    !Array.isArray(value.allowedCourseIds) ||
    value.allowedCourseIds.length === 0 ||
    value.allowedCourseIds.some((courseId) => typeof courseId !== "string" || !courseIdPattern.test(courseId))
  ) {
    throw new Error("Invalid private chat configuration.");
  }

  let origin;
  try {
    origin = new URL(value.allowedOrigin);
  } catch {
    throw new Error("Invalid private chat configuration.");
  }
  if (
    origin.protocol !== "https:" ||
    origin.origin !== value.allowedOrigin ||
    origin.host !== value.allowedHost ||
    typeof value.allowedHost !== "string"
  ) {
    throw new Error("Invalid private chat configuration.");
  }

  const port = value.port ?? defaultPort;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new Error("Invalid private chat configuration.");
  }
  return {
    allowedHost: value.allowedHost,
    allowedOrigin: value.allowedOrigin,
    allowedCourseIds: [...new Set(value.allowedCourseIds)],
    port,
  };
}

export async function loadPrivateChatConfiguration(configPath = defaultConfigPath) {
  if (!isPrivateConfigPath(configPath)) throw new Error("Private chat configuration must be under .local/lesson-chat.");
  let contents;
  try {
    contents = await readFile(resolve(process.cwd(), configPath), "utf8");
  } catch {
    throw new Error("Private chat configuration could not be read.");
  }
  try {
    return validateConfiguration(JSON.parse(contents));
  } catch {
    throw new Error("Private chat configuration is invalid.");
  }
}

export function createPrivateChatServer(configuration) {
  const validated = validateConfiguration(configuration);
  const answer = createCodexLessonAnswer();
  const server = createServer(
    createLessonChatHandler({
      allowedHost: validated.allowedHost,
      allowedOrigin: validated.allowedOrigin,
      allowedCourseIds: validated.allowedCourseIds,
      answer,
    }),
  );
  server.headersTimeout = 10_000;
  server.requestTimeout = 20_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 32;
  server.maxConnections = 32;
  return server;
}

export async function startPrivateChatServer(configPath = defaultConfigPath) {
  const configuration = await loadPrivateChatConfiguration(configPath);
  const server = createPrivateChatServer(configuration);
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(configuration.port, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });
  return server;
}

async function runFromCommandLine() {
  if (process.argv.length > 3) throw new Error("Use one optional private configuration path.");
  const configPath = process.argv[2] ?? defaultConfigPath;
  const server = await startPrivateChatServer(configPath);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : defaultPort;
  process.stdout.write(`Private lesson chat listening on loopback port ${port}.\n`);

  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    server.close(() => process.exit(0));
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runFromCommandLine().catch(() => {
    process.stderr.write("Private lesson chat could not start. Check the ignored local configuration and macOS Codex setup.\n");
    process.exitCode = 1;
  });
}
