const routePath = "/api/lesson-chat";
const maximumBodyBytes = 64 * 1024;
const maximumQuestionBytes = 4 * 1024;
const maximumContextBytes = 24 * 1024;
const maximumTurnBytes = 4 * 1024;
const maximumTurns = 12;
const maximumAnswerBytes = 12 * 1024;
const defaultAnswerTimeoutMs = 65_000;
const maximumAnswerTimeoutMs = 65_000;
const defaultBodyTimeoutMs = 15_000;
const maximumBodyTimeoutMs = 15_000;
const identifierPattern = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const forbiddenControlsPattern = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(response, status, value, request) {
  const body = JSON.stringify(value);
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("content-length", Buffer.byteLength(body));
  if (request.destroyAfterResponse) response.shouldKeepAlive = false;
  response.end(body, () => {
    if (request.destroyAfterResponse && !request.complete) request.destroy();
  });
}

function parseHost(value) {
  if (typeof value !== "string" || value.length === 0 || /[\s,/@?#]/.test(value)) {
    return undefined;
  }

  try {
    const parsed = new URL(`http://${value}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }
    return {
      authority: parsed.host.toLowerCase(),
      hostname: parsed.hostname.toLowerCase(),
      port: parsed.port,
    };
  } catch {
    return undefined;
  }
}

function validateConfiguration({ allowedHost, allowedOrigin, allowedCourseIds, answer, answerTimeoutMs, bodyTimeoutMs }) {
  const host = parseHost(allowedHost);
  if (!host) throw new TypeError("allowedHost must be a host name or authority.");

  let origin;
  try {
    const parsedOrigin = new URL(allowedOrigin);
    if (
      !["http:", "https:"].includes(parsedOrigin.protocol) ||
      parsedOrigin.origin !== allowedOrigin ||
      parsedOrigin.username ||
      parsedOrigin.password
    ) {
      throw new Error("Invalid origin");
    }
    origin = parsedOrigin.origin;
  } catch {
    throw new TypeError("allowedOrigin must be an HTTP or HTTPS origin.");
  }

  if (!Array.isArray(allowedCourseIds) || allowedCourseIds.length === 0) {
    throw new TypeError("allowedCourseIds must be a non-empty array.");
  }
  const courseIds = new Set(allowedCourseIds);
  if ([...courseIds].some((id) => typeof id !== "string" || !identifierPattern.test(id))) {
    throw new TypeError("allowedCourseIds must contain valid course IDs.");
  }
  if (typeof answer !== "function") throw new TypeError("answer must be a function.");

  const timeout = answerTimeoutMs ?? defaultAnswerTimeoutMs;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > maximumAnswerTimeoutMs) {
    throw new TypeError("answerTimeoutMs must be between 1 and 65000.");
  }

  const bodyTimeout = bodyTimeoutMs ?? defaultBodyTimeoutMs;
  if (!Number.isSafeInteger(bodyTimeout) || bodyTimeout < 1 || bodyTimeout > maximumBodyTimeoutMs) {
    throw new TypeError("bodyTimeoutMs must be between 1 and 15000.");
  }

  return { host, origin, courseIds, answer, answerTimeoutMs: timeout, bodyTimeoutMs: bodyTimeout };
}

function requireExactKeys(record, keys) {
  return (
    record !== null &&
    typeof record === "object" &&
    !Array.isArray(record) &&
    Object.keys(record).length === keys.length &&
    keys.every((key) => Object.hasOwn(record, key))
  );
}

function validateText(value, maximumBytes, label, { nonempty = true } = {}) {
  if (typeof value !== "string") throw new RequestError(400, `Invalid ${label}.`);
  if (Buffer.byteLength(value, "utf8") > maximumBytes) {
    throw new RequestError(413, `The ${label} is too large.`);
  }
  if ((nonempty && value.trim().length === 0) || forbiddenControlsPattern.test(value)) {
    throw new RequestError(400, `Invalid ${label}.`);
  }
  return value;
}

function validateRequestPayload(value, courseIds) {
  const keys = ["courseId", "chapterId", "blockId", "question", "context", "turns"];
  if (!requireExactKeys(value, keys)) throw new RequestError(400, "Invalid chat request.");
  if (
    !identifierPattern.test(value.courseId ?? "") ||
    !courseIds.has(value.courseId) ||
    !identifierPattern.test(value.chapterId ?? "") ||
    !identifierPattern.test(value.blockId ?? "")
  ) {
    throw new RequestError(400, "Invalid lesson location.");
  }

  const question = validateText(value.question, maximumQuestionBytes, "question");
  const context = validateText(value.context, maximumContextBytes, "lesson context");
  if (!Array.isArray(value.turns) || value.turns.length > maximumTurns) {
    throw new RequestError(400, "Invalid conversation history.");
  }

  let totalTurnBytes = 0;
  const turns = value.turns.map((turn) => {
    if (!requireExactKeys(turn, ["role", "content"]) || !["user", "assistant"].includes(turn.role)) {
      throw new RequestError(400, "Invalid conversation history.");
    }
    const content = validateText(turn.content, maximumTurnBytes, "conversation turn");
    totalTurnBytes += Buffer.byteLength(content, "utf8");
    if (totalTurnBytes > maximumContextBytes) {
      throw new RequestError(413, "Conversation history is too large.");
    }
    return { role: turn.role, content };
  });

  return {
    courseId: value.courseId,
    chapterId: value.chapterId,
    blockId: value.blockId,
    question,
    context,
    turns,
  };
}

function isJsonContentType(value) {
  if (typeof value !== "string") return false;
  const [mediaType, ...parameters] = value.split(";");
  if (mediaType.trim().toLowerCase() !== "application/json") return false;
  return parameters.every((parameter) => {
    const [key, valuePart, ...extras] = parameter.split("=");
    return (
      extras.length === 0 &&
      key?.trim().toLowerCase() === "charset" &&
      valuePart?.trim().replace(/^"|"$/g, "").toLowerCase() === "utf-8"
    );
  });
}

async function readJsonBody(request, bodyTimeoutMs) {
  const lengthHeader = request.headers["content-length"];
  if (lengthHeader !== undefined) {
    if (!/^\d+$/.test(lengthHeader)) throw new RequestError(400, "Invalid request body.");
    if (Number(lengthHeader) > maximumBodyBytes) {
      request.destroyAfterResponse = true;
      throw new RequestError(413, "The chat request is too large.");
    }
  }

  const contentEncoding = request.headers["content-encoding"];
  if (contentEncoding && contentEncoding.toLowerCase() !== "identity") {
    throw new RequestError(415, "Compressed chat requests are not supported.");
  }

  const chunks = [];
  let byteLength = 0;
  await new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      request.removeListener("data", onData);
      request.removeListener("end", onEnd);
      request.removeListener("error", onError);
      request.removeListener("aborted", onAborted);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onData = (chunk) => {
      byteLength += chunk.byteLength;
      if (byteLength > maximumBodyBytes) {
        request.pause();
        request.destroyAfterResponse = true;
        finish(new RequestError(413, "The chat request is too large."));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish();
    const onError = (error) => finish(error);
    const onAborted = () => finish(new RequestError(400, "Incomplete chat request."));
    const timer = setTimeout(() => {
      request.pause();
      request.destroyAfterResponse = true;
      finish(new RequestError(408, "Your chat request took too long to upload."));
    }, bodyTimeoutMs);
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    request.once("aborted", onAborted);
  });

  try {
    return JSON.parse(Buffer.concat(chunks, byteLength).toString("utf8"));
  } catch {
    throw new RequestError(400, "Invalid JSON request body.");
  }
}

function routeMatches(request) {
  return request.url === routePath;
}

function timeoutAnswer(answer, payload, timeoutMs) {
  let timer;
  const answerPromise = Promise.resolve().then(() => answer(payload));
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const timeout = new Error("Lesson chat answer timed out.");
      timeout.name = "TimeoutError";
      reject(timeout);
    }, timeoutMs);
  });
  return Promise.race([answerPromise, timeoutPromise]).finally(() => clearTimeout(timer));
}

export function createLessonChatHandler(options) {
  const { host, origin, courseIds, answer, answerTimeoutMs, bodyTimeoutMs } = validateConfiguration(options);
  let activeAnswers = 0;

  return async function lessonChatHandler(request, response) {
    if (!routeMatches(request)) {
      sendJson(response, 404, { error: "Not found." }, request);
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("allow", "POST");
      sendJson(response, 405, { error: "Use POST to ask the lesson tutor." }, request);
      return;
    }
    const requestHost = parseHost(request.headers.host);
    const hostMatches =
      requestHost &&
      (host.port ? requestHost.authority === host.authority : requestHost.hostname === host.hostname);
    if (!hostMatches || request.headers.origin !== origin) {
      sendJson(response, 403, { error: "This lesson chat origin is not allowed." }, request);
      return;
    }
    if (!isJsonContentType(request.headers["content-type"])) {
      sendJson(response, 415, { error: "Send a JSON chat request." }, request);
      return;
    }

    let payload;
    try {
      payload = validateRequestPayload(await readJsonBody(request, bodyTimeoutMs), courseIds);
    } catch (error) {
      if (error instanceof RequestError) {
        sendJson(response, error.status, { error: error.message }, request);
      } else {
        sendJson(response, 400, { error: "Invalid chat request." }, request);
      }
      return;
    }

    if (activeAnswers >= 1) {
      sendJson(response, 503, { error: "The lesson tutor is busy. Try again shortly." }, request);
      return;
    }

    activeAnswers += 1;
    try {
      const answerText = await timeoutAnswer(answer, payload, answerTimeoutMs);
      if (
        typeof answerText !== "string" ||
        answerText.trim().length === 0 ||
        Buffer.byteLength(answerText, "utf8") > maximumAnswerBytes
      ) {
        sendJson(response, 502, { error: "The lesson tutor returned an unusable answer." }, request);
        return;
      }
      sendJson(response, 200, { answer: answerText }, request);
    } catch (error) {
      if (error?.name === "TimeoutError") {
        sendJson(response, 504, { error: "The lesson tutor took too long. Your question is still available to retry." }, request);
      } else {
        sendJson(response, 502, { error: "The lesson tutor could not answer. Your question is still available to retry." }, request);
      }
    } finally {
      activeAnswers -= 1;
    }
  };
}
