import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as bundle } from "esbuild";
import { createBuiltCourse, validateRegistry } from "./course.ts";
import { MAX_CHECKPOINT_BYTES } from "./checkpoint.ts";
import {
  companionCatalogMetadata,
  MAX_COMPANION_CATALOG_BYTES,
  validateCompanionCatalog,
} from "./companionCatalog.ts";
import { renderMarkdown } from "./markdown.mjs";
import { serializeBuiltCourse } from "./manifest.ts";

const hostedRequiredGeneratedFiles = [
  "course.json",
  "index.html",
  "reader.css",
  "reader.js",
];
const standaloneRequiredGeneratedFiles = ["index.html"];
const markerFile = ".tutorial-workbench-generated.json";
const reservedGeneratedAssetNames = [
  ...hostedRequiredGeneratedFiles,
  ...standaloneRequiredGeneratedFiles,
  markerFile,
  "THIRD-PARTY-NOTICES.txt",
  "licenses.json",
  "companions.json",
];
const portableBrowserAssetName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const windowsDeviceAssetName =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/;
const textDecoder = new TextDecoder("utf-8", { fatal: true });
const frameworkRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const reservedCompanionCourse = "pagecraft-row-codec";

function fail(message) {
  throw new Error(message);
}

function isPortableBrowserAssetName(name) {
  return (
    portableBrowserAssetName.test(name) &&
    !name.endsWith(".") &&
    !windowsDeviceAssetName.test(name.toLowerCase())
  );
}

function validateReference(reference, context) {
  if (typeof reference !== "string" || reference.trim() === "") {
    fail(`${context} file must be a non-empty string.`);
  }
  if (
    isAbsolute(reference) ||
    win32.isAbsolute(reference) ||
    reference.includes("\\") ||
    reference.includes("\0") ||
    reference.includes(":")
  ) {
    fail(`${context} file must be a relative portable path.`);
  }
  const segments = reference.split("/");
  if (
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    fail(`${context} file must stay within the course root.`);
  }
}

function isInside(directory, candidate) {
  const pathFromRoot = relative(directory, candidate);
  return (
    pathFromRoot !== "" &&
    pathFromRoot !== ".." &&
    !pathFromRoot.startsWith(`..${sep}`) &&
    !isAbsolute(pathFromRoot)
  );
}

async function resolveCourseFile(courseRoot, reference, context) {
  validateReference(reference, context);
  const requestedPath = resolve(courseRoot, ...reference.split("/"));
  let resolvedPath;
  try {
    resolvedPath = await realpath(requestedPath);
  } catch {
    fail(`${context} file "${reference}" could not be read.`);
  }
  if (!isInside(courseRoot, resolvedPath)) {
    fail(`${context} file "${reference}" resolves outside the course root.`);
  }

  let fileStat;
  try {
    fileStat = await stat(resolvedPath);
  } catch {
    fail(`${context} file "${reference}" could not be read.`);
  }
  if (!fileStat.isFile())
    fail(`${context} file "${reference}" must be a file.`);

  return { resolvedPath, fileStat };
}

async function readCourseFile(courseRoot, reference, context) {
  const { resolvedPath } = await resolveCourseFile(
    courseRoot,
    reference,
    context,
  );

  try {
    return textDecoder.decode(await readFile(resolvedPath));
  } catch {
    fail(`${context} file "${reference}" must contain UTF-8 text.`);
  }
}

async function readBinaryCourseFile(courseRoot, reference, context, maxBytes) {
  const { resolvedPath, fileStat } = await resolveCourseFile(
    courseRoot,
    reference,
    context,
  );
  const byteLimit = Math.min(maxBytes, MAX_CHECKPOINT_BYTES);
  if (fileStat.size > byteLimit) {
    fail(
      `${context} file "${reference}" exceeds the 16 MiB checkpoint size limit.`,
    );
  }

  let content;
  try {
    content = await readFile(resolvedPath);
  } catch {
    fail(`${context} file "${reference}" could not be read.`);
  }
  if (content.byteLength > byteLimit) {
    fail(
      `${context} file "${reference}" exceeds the 16 MiB checkpoint size limit.`,
    );
  }
  return content;
}

async function readCourse(courseRootPath, modules) {
  let courseRoot;
  try {
    courseRoot = await realpath(courseRootPath);
  } catch {
    fail("Course root could not be read.");
  }
  try {
    if (!(await stat(courseRoot)).isDirectory())
      fail("Course root must be a directory.");
  } catch {
    fail("Course root must be a directory.");
  }

  const manifestText = await readCourseFile(
    courseRoot,
    "course.json",
    "course.json",
  );
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    fail("course.json must contain valid JSON.");
  }
  const course = await createBuiltCourse(
    manifest,
    modules,
    (reference, context) => readCourseFile(courseRoot, reference, context),
    renderMarkdown,
    (reference, context, maxBytes) =>
      readBinaryCourseFile(courseRoot, reference, context, maxBytes),
  );
  const companionCatalog = await readCompanionCatalog(courseRoot, course);
  return { course, companionCatalog };
}

async function readCompanionCatalog(courseRoot, course) {
  const catalogPath = resolve(courseRoot, "companions.json");
  let catalogStat;
  try {
    catalogStat = await lstat(catalogPath);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    fail("companions.json could not be read.");
  }
  if (catalogStat.isSymbolicLink() || !catalogStat.isFile()) {
    fail("companions.json must be a regular file.");
  }
  if (catalogStat.size > MAX_COMPANION_CATALOG_BYTES) {
    fail("companions.json exceeds the 1 MiB size limit.");
  }
  if (course.id === reservedCompanionCourse) {
    fail(`Course id "${reservedCompanionCourse}" is reserved for the built-in companion pilot.`);
  }

  const source = await readCourseFile(
    courseRoot,
    "companions.json",
    "companions.json",
  );
  if (Buffer.byteLength(source, "utf8") > MAX_COMPANION_CATALOG_BYTES) {
    fail("companions.json exceeds the 1 MiB size limit.");
  }
  let value;
  try {
    value = parseCompanionJson(source);
  } catch {
    fail("companions.json must contain valid JSON without duplicate object keys.");
  }
  return validateCompanionCatalog(value, course);
}

function parseCompanionJson(source) {
  const value = JSON.parse(source);
  let offset = 0;

  function skipWhitespace() {
    while (/\s/.test(source[offset] ?? "")) offset += 1;
  }

  function readString() {
    const start = offset;
    offset += 1;
    while (offset < source.length) {
      const character = source[offset++];
      if (character === "\\") {
        offset += 1;
      } else if (character === '"') {
        return JSON.parse(source.slice(start, offset));
      }
    }
    throw new Error("Invalid JSON string.");
  }

  function scanObject() {
    offset += 1;
    const keys = new Set();
    skipWhitespace();
    if (source[offset] === "}") {
      offset += 1;
      return;
    }
    while (offset < source.length) {
      skipWhitespace();
      const key = readString();
      if (keys.has(key)) throw new Error("Duplicate JSON object key.");
      keys.add(key);
      skipWhitespace();
      offset += 1;
      scanValue();
      skipWhitespace();
      if (source[offset] === "}") {
        offset += 1;
        return;
      }
      offset += 1;
    }
    throw new Error("Invalid JSON object.");
  }

  function scanArray() {
    offset += 1;
    skipWhitespace();
    if (source[offset] === "]") {
      offset += 1;
      return;
    }
    while (offset < source.length) {
      scanValue();
      skipWhitespace();
      if (source[offset] === "]") {
        offset += 1;
        return;
      }
      offset += 1;
    }
    throw new Error("Invalid JSON array.");
  }

  function scanValue() {
    skipWhitespace();
    if (source[offset] === "{") return scanObject();
    if (source[offset] === "[") return scanArray();
    if (source[offset] === '"') {
      readString();
      return;
    }
    while (
      offset < source.length &&
      !/[\s,}\]]/.test(source[offset])
    ) {
      offset += 1;
    }
  }

  scanValue();
  return value;
}

function htmlDocument() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Tutorial</title>
    <link rel="stylesheet" href="./reader.css">
    <script type="module" src="./reader.js"></script>
  </head>
  <body>
    <div id="reader" aria-busy="true">Loading course…</div>
  </body>
</html>
`;
}

function standaloneHtmlDocument(styles, readerBundle, course, assets, notices) {
  const boot = escapeInlineJson({ course, assets, notices });
  const encodedBundle = Buffer.from(readerBundle).toString("base64");
  const stylesText = textDecoder.decode(styles);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Tutorial</title>
    <style>${stylesText}</style>
  </head>
  <body>
    <div id="reader" aria-busy="true">Loading course…</div>
    <script id="reader-boot" type="application/json">${boot}</script>
    <script>
      const sourceBytes = Uint8Array.from(atob("${encodedBundle}"), (byte) => byte.charCodeAt(0));
      const sourceText = new TextDecoder().decode(sourceBytes);
      const readerScript = document.createElement("script");
      readerScript.textContent = sourceText;
      document.body.append(readerScript);
      readerScript.remove();
    </script>
  </body>
</html>
`;
}

function escapeInlineJson(value) {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function markerFor(files, mode) {
  const hashes = Object.fromEntries(
    Object.keys(files)
      .sort()
      .map((name) => [name, sha256(files[name])]),
  );
  return `${JSON.stringify(
    { formatVersion: 2, mode, files: hashes },
    null,
    2,
  )}\n`;
}

async function inspectOutput(outputDirectory) {
  let directoryStat;
  try {
    directoryStat = await lstat(outputDirectory);
  } catch (error) {
    if (error.code === "ENOENT") return { exists: false, kind: "missing" };
    throw error;
  }
  if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
    fail("Output path must be a real directory, not a file or symlink.");
  }

  const entries = (await readdir(outputDirectory, { withFileTypes: true }))
    .map((entry) => entry.name)
    .sort();
  if (entries.length === 0) return { exists: true, kind: "empty" };

  let marker;
  const markerPath = resolve(outputDirectory, markerFile);
  try {
    const markerStat = await lstat(markerPath);
    if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
      fail(
        "Refusing to replace an output directory with an invalid build marker.",
      );
    }
    marker = JSON.parse(await readFile(markerPath, "utf8"));
  } catch {
    fail(
      "Refusing to replace an output directory without a valid build marker.",
    );
  }
  const mode =
    marker?.formatVersion === 1
      ? "hosted"
      : marker?.formatVersion === 2 &&
          (marker.mode === "hosted" || marker.mode === "standalone")
        ? marker.mode
        : undefined;
  const requiredGeneratedFiles =
    mode === "standalone"
      ? standaloneRequiredGeneratedFiles
      : hostedRequiredGeneratedFiles;
  if (
    !mode ||
    !marker.files ||
    typeof marker.files !== "object" ||
    Array.isArray(marker.files) ||
    requiredGeneratedFiles.some((name) => !Object.hasOwn(marker.files, name))
  ) {
    fail(
      "Refusing to replace an output directory without a valid build marker.",
    );
  }

  const generatedFiles = Object.keys(marker.files).sort();
  if (
    generatedFiles.some(
      (name) =>
        !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ||
        name === markerFile ||
        typeof marker.files[name] !== "string" ||
        !/^[a-f0-9]{64}$/.test(marker.files[name]),
    )
  ) {
    fail(
      "Refusing to replace an output directory without a valid build marker.",
    );
  }
  const expectedEntries = [...generatedFiles, markerFile].sort();
  if (JSON.stringify(entries) !== JSON.stringify(expectedEntries)) {
    fail("Refusing to replace an output directory with unexpected files.");
  }

  for (const name of generatedFiles) {
    const filePath = resolve(outputDirectory, name);
    const fileStat = await lstat(filePath);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      fail("Refusing to replace a modified generated artifact.");
    }
    const actualHash = sha256(await readFile(filePath));
    if (actualHash !== marker.files[name]) {
      fail("Refusing to replace a modified generated artifact.");
    }
  }

  return { exists: true, kind: "generated" };
}

async function createTemporarySibling(parentDirectory, name, suffix) {
  const temporary = await mkdtemp(
    resolve(parentDirectory, `.${name}.${suffix}-`),
  );
  return temporary;
}

async function installOutput(outputDirectoryPath, files, mode) {
  const outputDirectory = resolve(outputDirectoryPath);
  const parentDirectory = dirname(outputDirectory);
  await mkdir(parentDirectory, { recursive: true });
  await realpath(parentDirectory);

  const initialState = await inspectOutput(outputDirectory);
  const outputName = basename(outputDirectory);
  const stagingDirectory = await createTemporarySibling(
    parentDirectory,
    outputName,
    "staging",
  );
  try {
    for (const name of Object.keys(files)) {
      await writeFile(resolve(stagingDirectory, name), files[name]);
    }
    await writeFile(
      resolve(stagingDirectory, markerFile),
      markerFor(files, mode),
    );

    if (!initialState.exists) {
      await rename(stagingDirectory, outputDirectory);
      return;
    }

    const backupDirectory = await createTemporarySibling(
      parentDirectory,
      outputName,
      "backup",
    );
    await rm(backupDirectory, { recursive: true });
    await rename(outputDirectory, backupDirectory);
    try {
      const movedState = await inspectOutput(backupDirectory);
      if (movedState.kind !== initialState.kind) {
        fail("Output changed while the build was being installed.");
      }
      await rename(stagingDirectory, outputDirectory);
    } catch (error) {
      await rename(backupDirectory, outputDirectory);
      throw error;
    }
    await rm(backupDirectory, { recursive: true });
  } finally {
    await rm(stagingDirectory, { recursive: true, force: true });
  }
}

async function loadRegistry(registryPath) {
  if (!registryPath) return [];
  const registryModule = await import(
    pathToFileURL(resolve(registryPath)).href
  );
  if (!Array.isArray(registryModule.default)) {
    fail("The trusted module registry must default-export an array.");
  }
  return registryModule.default;
}

function selectedModulesFor(course, modules) {
  const selectedIds = new Set(
    course.chapters.flatMap((chapter) =>
      chapter.blocks.flatMap((block) =>
        block.kind === "example" ||
        block.kind === "exercise" ||
        block.kind === "lab"
          ? [block.moduleId]
          : [],
      ),
    ),
  );
  return modules.filter((module) => selectedIds.has(module.id));
}

async function preflightSelectedAssets(selectedModules) {
  const outputNameDeclarations = new Map(
    reservedGeneratedAssetNames.map((name) => [
      name.toLowerCase(),
      { name, moduleId: null },
    ]),
  );
  const declarations = [];

  for (const module of selectedModules) {
    if (module.assets !== undefined && !Array.isArray(module.assets)) {
      fail(`Module "${module.id}" browser assets must be an array.`);
    }

    for (const asset of module.assets ?? []) {
      if (!asset || typeof asset !== "object") {
        fail(`Module "${module.id}" declares an invalid browser asset.`);
      }
      const assetName =
        typeof asset.outputName === "string"
          ? `"${asset.outputName}"`
          : "with no output name";
      if (
        typeof asset.outputName !== "string" ||
        !isPortableBrowserAssetName(asset.outputName) ||
        !asset.source ||
        asset.source.protocol !== "file:"
      ) {
        fail(
          `Module "${module.id}" declares an invalid browser asset ${assetName}; its source must be a file URL and its output name must be portable.`,
        );
      }
      const outputNameKey = asset.outputName.toLowerCase();
      const existingDeclaration = outputNameDeclarations.get(outputNameKey);
      if (existingDeclaration) {
        const previousDeclaration =
          existingDeclaration.moduleId === null
            ? `generated output "${existingDeclaration.name}" owned by the framework`
            : `browser asset "${existingDeclaration.name}" declared by module "${existingDeclaration.moduleId}"`;
        fail(
          `Duplicate browser asset "${asset.outputName}" declared by module "${module.id}" conflicts with ${previousDeclaration}.`,
        );
      }
      outputNameDeclarations.set(outputNameKey, {
        name: asset.outputName,
        moduleId: module.id,
      });

      let sourcePath;
      try {
        sourcePath = fileURLToPath(asset.source);
      } catch {
        fail(
          `Module "${module.id}" browser asset "${asset.outputName}" must use a valid file URL.`,
        );
      }

      let sourceStat;
      try {
        sourceStat = await stat(sourcePath);
      } catch {
        fail(
          `Module "${module.id}" browser asset "${asset.outputName}" could not be found or read.`,
        );
      }
      if (!sourceStat.isFile()) {
        fail(
          `Module "${module.id}" browser asset "${asset.outputName}" must be a file.`,
        );
      }
      declarations.push({ module, asset, sourcePath });
    }
  }

  return declarations;
}

function moduleBrowserEntry(
  modules,
  standalone,
  chatServiceEnabled,
  flashCompanionsEnabled,
  companions,
) {
  const imports = modules.map(
    (module, index) =>
      `import { createBrowserModule as module${index} } from ${JSON.stringify(fileURLToPath(module.browserEntry))};`,
  );
  const values = modules.map((_, index) => `module${index}()`).join(", ");
  const moduleAssets = modules.map((module) => ({
    moduleId: module.id,
    outputNames: (module.assets ?? []).map((asset) => asset.outputName),
  }));
  const companionValue =
    companions === undefined ? "undefined" : safeJavaScriptJson(companions);
  return [
    `import { startReader } from ${JSON.stringify(readerEntryPath())};`,
    ...imports,
    `void startReader({ modules: [${values}], moduleAssets: ${JSON.stringify(moduleAssets)}, standalone: ${standalone}, chatServiceEnabled: ${chatServiceEnabled}, flashCompanionsEnabled: ${flashCompanionsEnabled}, companionCatalog: ${companionValue} });`,
  ].join("\n");
}

function safeJavaScriptJson(value) {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function readerEntryPath() {
  const sourceEntry = new URL("./reader.ts", import.meta.url);
  return fileURLToPath(
    existsSync(sourceEntry)
      ? sourceEntry
      : new URL("./reader.js", import.meta.url),
  );
}

async function bundleReader(
  modules,
  standalone,
  chatServiceEnabled,
  flashCompanionsEnabled,
  companions,
) {
  const result = await bundle({
    absWorkingDir: frameworkRoot,
    stdin: {
      contents: moduleBrowserEntry(
        modules,
        standalone,
        chatServiceEnabled,
        flashCompanionsEnabled,
        companions,
      ),
      resolveDir: frameworkRoot,
      sourcefile: "reader-entry.ts",
      loader: "ts",
    },
    bundle: true,
    format: standalone ? "iife" : "esm",
    platform: "browser",
    target: "es2022",
    sourcemap: false,
    legalComments: "none",
    minify: true,
    metafile: true,
    write: false,
  });
  if (result.outputFiles.length !== 1) {
    fail("The selected browser modules did not produce one reader bundle.");
  }
  return {
    contents: result.outputFiles[0].contents,
    thirdPartyNotices: await collectThirdPartyNotices(result.metafile.inputs),
  };
}

async function collectThirdPartyNotices(inputs) {
  const packageDirectories = new Set();
  for (const input of Object.keys(inputs)) {
    const inputPath = isAbsolute(input) ? input : resolve(frameworkRoot, input);
    const packageDirectory = nearestDependencyPackageDirectory(inputPath);
    if (packageDirectory && packageDirectory !== frameworkRoot) {
      packageDirectories.add(packageDirectory);
    }
  }

  const packages = await Promise.all(
    [...packageDirectories].map(async (directory) => {
      const manifest = JSON.parse(
        await readFile(resolve(directory, "package.json"), "utf8"),
      );
      const entries = await readdir(directory);
      const licenseFile = entries
        .filter((entry) => /^(LICENSE|LICENCE|COPYING)([._-].*)?$/i.test(entry))
        .sort()[0];
      if (!licenseFile) {
        throw new Error(
          `No license file found for bundled dependency ${manifest.name}.`,
        );
      }
      const licenseText = await readFile(
        resolve(directory, licenseFile),
        "utf8",
      );
      const license =
        typeof manifest.license === "string"
          ? manifest.license
          : (manifest.license?.type ?? "Unspecified");
      return {
        name: manifest.name,
        version: manifest.version,
        text: `Package: ${manifest.name} ${manifest.version}\nDeclared license: ${license}\n\n${licenseText.trim()}`,
      };
    }),
  );
  packages.sort((left, right) =>
    `${left.name}@${left.version}`.localeCompare(
      `${right.name}@${right.version}`,
    ),
  );
  return packages.length
    ? `${packages.map(({ text }) => text).join("\n\n---\n\n")}\n`
    : undefined;
}

function nearestDependencyPackageDirectory(inputPath) {
  let directory = dirname(inputPath);
  while (directory !== dirname(directory)) {
    if (basename(directory) === "node_modules") {
      const segments = relative(directory, inputPath).split(sep);
      const packageLength = segments[0]?.startsWith("@") ? 2 : 1;
      if (segments.length >= packageLength) {
        return resolve(directory, ...segments.slice(0, packageLength));
      }
      return undefined;
    }
    directory = dirname(directory);
  }
  return undefined;
}

async function build(
  courseRootPath,
  outputDirectoryPath,
  registryPath,
  standalone,
  chatServiceEnabled,
  flashCompanionsEnabled,
) {
  const modules = await loadRegistry(registryPath);
  validateRegistry(modules);
  const { course, companionCatalog } = await readCourse(courseRootPath, modules);
  if (
    flashCompanionsEnabled &&
    companionCatalog === undefined &&
    course.id !== reservedCompanionCourse
  ) {
    fail("--flash-companions requires companions.json for this course.");
  }
  const selectedModules = selectedModulesFor(course, modules);
  const selectedAssetDeclarations =
    await preflightSelectedAssets(selectedModules);
  const [readerBundle, readerStyles] = await Promise.all([
    bundleReader(
      selectedModules,
      standalone,
      chatServiceEnabled,
      flashCompanionsEnabled,
      companionCatalog === undefined
        ? undefined
        : flashCompanionsEnabled
          ? companionCatalogMetadata(companionCatalog)
          : companionCatalog,
    ),
    readFile(new URL("./reader.css", import.meta.url)),
  ]);
  const assets = new Map();
  if (readerBundle.thirdPartyNotices) {
    assets.set(
      "THIRD-PARTY-NOTICES.txt",
      Buffer.from(readerBundle.thirdPartyNotices),
    );
  }
  for (const { module, asset, sourcePath } of selectedAssetDeclarations) {
    try {
      assets.set(asset.outputName, await readFile(sourcePath));
    } catch {
      fail(
        `Module "${module.id}" browser asset "${asset.outputName}" could not be read.`,
      );
    }
  }
  const workbenchLicense = await readFile(
    resolve(frameworkRoot, "LICENSE"),
    "utf8",
  );
  const notices = [
    {
      title: "Tutorial Workbench software — Apache License 2.0",
      text: workbenchLicense.trim(),
    },
  ];
  if (readerBundle.thirdPartyNotices) {
    notices.push({
      title: "Third-party dependency notices",
      text: readerBundle.thirdPartyNotices,
    });
  }
  for (const module of selectedModules) {
    for (const { outputName } of module.assets ?? []) {
      if (/(?:^|[-_.])(LICENSE|LICENCE|COPYING)(?:[-_.]|$)/i.test(outputName)) {
        notices.push({
          title: outputName,
          text: textDecoder.decode(assets.get(outputName)),
        });
      }
    }
  }
  let files;
  if (standalone) {
    const embeddedAssets = Object.fromEntries(
      selectedModules.map((module) => [
        module.id,
        Object.fromEntries(
          (module.assets ?? []).map(({ outputName }) => [
            outputName,
            assets.get(outputName).toString("base64"),
          ]),
        ),
      ]),
    );
    files = {
      "index.html": standaloneHtmlDocument(
        readerStyles,
        readerBundle.contents,
        course,
        embeddedAssets,
        notices,
      ),
    };
  } else {
    files = {
      "course.json": serializeBuiltCourse(course),
      "index.html": htmlDocument(),
      "reader.css": readerStyles,
      "reader.js": readerBundle.contents,
      "licenses.json": JSON.stringify(notices),
      ...Object.fromEntries(assets),
    };
  }
  await installOutput(
    outputDirectoryPath,
    files,
    standalone ? "standalone" : "hosted",
  );
}

async function validateCourse(courseRootPath, registryPath) {
  const modules = await loadRegistry(registryPath);
  validateRegistry(modules);
  const { course } = await readCourse(courseRootPath, modules);
  const selectedModules = selectedModulesFor(course, modules);
  await preflightSelectedAssets(selectedModules);
}

async function buildFromArguments(arguments_, usage) {
  const knownFlags = new Set([
    "--standalone",
    "--chat-service",
    "--flash-companions",
  ]);
  const flags = new Set();
  const positional = [];
  let readingFlags = false;
  for (const argument of arguments_) {
    if (argument.startsWith("--")) {
      readingFlags = true;
      if (!knownFlags.has(argument) || flags.has(argument)) fail(usage);
      flags.add(argument);
      continue;
    }
    if (readingFlags) fail(usage);
    positional.push(argument);
  }
  if (positional.length < 2 || positional.length > 3) {
    fail(usage);
  }
  const standalone = flags.has("--standalone");
  const chatServiceEnabled = flags.has("--chat-service");
  const flashCompanionsEnabled = flags.has("--flash-companions");
  if (standalone && flashCompanionsEnabled) {
    fail("MiniFlash companions require a hosted private reader.");
  }
  const [courseRoot, outputDirectory, registryPath] = positional;
  await build(
    courseRoot,
    outputDirectory,
    registryPath,
    standalone,
    chatServiceEnabled,
    flashCompanionsEnabled,
  );
  process.stdout.write(
    standalone ? "Built standalone reader.\n" : "Built hosted reader.\n",
  );
}

const initialCourseFiles = (courseId) => ({
  "course.json": `${JSON.stringify(
    {
      formatVersion: 3,
      id: courseId,
      revision: 1,
      title: "My tutorial",
      chapters: [
        {
          id: "getting-started",
          title: "Getting started",
          blocks: [{ id: "welcome", kind: "prose", file: "welcome.md" }],
        },
      ],
    },
    null,
    2,
  )}\n`,
  "welcome.md": `# Welcome\n\nThis is your tutorial. Introduce its subject here, then edit this chapter as you develop your lessons.\n`,
  "README.md": `# Your tutorial\n\nEdit the course title in \`course.json\` and write your lesson in \`welcome.md\`. Before sharing, choose the course, chapter, and block IDs in \`course.json\`; keep them stable afterward because reader links and browser progress use them. Titles and prose remain editable.\n\nThis course expects Tutorial Workbench to be installed in the parent directory's \`node_modules\` directory. From this course directory, run:\n\n\`\`\`sh\n../node_modules/.bin/tutorial validate .\n../node_modules/.bin/tutorial build . build\n../node_modules/.bin/tutorial build . build-standalone --standalone\n\`\`\`\n`,
});

async function initializeCourse(courseRoot, courseId) {
  const targetPath = resolve(courseRoot);
  await mkdir(targetPath);
  try {
    for (const [name, contents] of Object.entries(
      initialCourseFiles(courseId),
    )) {
      await writeFile(resolve(targetPath, name), contents, { flag: "wx" });
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not complete the course. Incomplete output remains at "${targetPath}"; inspect it and remove it if needed. ${reason}`,
      { cause: error },
    );
  }
  process.stdout.write(`Initialized tutorial course at ${targetPath}.\n`);
}

async function initFromArguments(arguments_) {
  const usage = "Usage: tutorial init <courseRoot> --id <courseId>";
  if (arguments_[0] === "--help" || arguments_[0] === "-h") {
    process.stdout.write(`${usage}\n`);
    return;
  }
  if (
    arguments_.length !== 3 ||
    arguments_[1] !== "--id" ||
    arguments_[0].startsWith("--")
  ) {
    fail(usage);
  }
  const [courseRoot, , courseId] = arguments_;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(courseId)) {
    fail("Course ID must use lowercase letters, numbers, and hyphens.");
  }
  await initializeCourse(courseRoot, courseId);
}

function commandHelp() {
  return [
    "Usage: tutorial <command> [arguments]",
    "",
    "Commands:",
    "  init <courseRoot> --id <courseId>    Create a minimal prose course.",
    "  validate <courseRoot> [registry.mjs]  Check course authoring inputs without creating reader output.",
    "  build <courseRoot> <outputDir> [registry.mjs] [--standalone] [--chat-service] [--flash-companions]",
    "",
    "Validation does not generate reader output or establish exercise correctness; it does not replace future runtime verification.",
    "Trusted registry imports and preparation hooks run normally and may have side effects.",
  ].join("\n");
}

async function validateFromArguments(arguments_) {
  const usage = "Usage: tutorial validate <courseRoot> [registry.mjs]";
  if (arguments_[0] === "--help" || arguments_[0] === "-h") {
    process.stdout.write(`${usage}\n`);
    return;
  }
  if (
    arguments_.length < 1 ||
    arguments_.length > 2 ||
    arguments_.some((argument) => argument.startsWith("--"))
  ) {
    fail(usage);
  }
  await validateCourse(arguments_[0], arguments_[1]);
  process.stdout.write("Course validation passed.\n");
}

export async function runCli(arguments_) {
  const buildUsage =
    "Usage: tutorial build <courseRoot> <outputDir> [registry.mjs] [--standalone] [--chat-service] [--flash-companions]";
  if (
    arguments_[0] === "--help" ||
    arguments_[0] === "-h" ||
    arguments_[0] === "help"
  ) {
    process.stdout.write(`${commandHelp()}\n`);
    return;
  }
  if (arguments_[0] === "validate") {
    await validateFromArguments(arguments_.slice(1));
    return;
  }
  if (arguments_[0] === "init") {
    await initFromArguments(arguments_.slice(1));
    return;
  }
  if (arguments_[0] === "build") {
    if (arguments_[1] === "--help" || arguments_[1] === "-h") {
      process.stdout.write(`${buildUsage}\n`);
      return;
    }
    await buildFromArguments(arguments_.slice(1), buildUsage);
    return;
  }
  fail(commandHelp());
}

async function main() {
  const arguments_ = process.argv.slice(2);
  if (
    arguments_[0] === "build" ||
    arguments_[0] === "init" ||
    arguments_[0] === "validate" ||
    arguments_[0] === "--help" ||
    arguments_[0] === "-h" ||
    arguments_[0] === "help"
  ) {
    await runCli(arguments_);
    return;
  }
  await buildFromArguments(
    arguments_,
    "Usage: node src/authoring/build.mjs <courseRoot> <outputDir> [registry.mjs] [--standalone] [--chat-service] [--flash-companions]",
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    const action =
      process.argv[2] === "validate"
        ? "Validation"
        : process.argv[2] === "init"
          ? "Initialization"
          : "Build";
    process.stderr.write(`${action} failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
