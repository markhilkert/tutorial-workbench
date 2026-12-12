import { execFileSync } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { copyModulePackageAssets } from "./package-assets.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = resolve(repositoryRoot, "src");
const outputRoot = resolve(repositoryRoot, "dist");

async function collectTypeScript(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = resolve(directory, entry.name);
      return entry.isDirectory() ? collectTypeScript(path) : [path];
    }),
  );
  return nested
    .flat()
    .filter((path) => path.endsWith(".ts") && !path.endsWith(".d.ts"));
}

function outputPath(sourcePath) {
  return resolve(outputRoot, relative(sourceRoot, sourcePath)).replace(
    /\.ts$/,
    ".js",
  );
}

function resolveModuleSpecifier(specifier) {
  if (specifier.endsWith(".ts")) return `${specifier.slice(0, -3)}.js`;
  if (extname(specifier)) return specifier;
  return `${specifier}.js`;
}

function rewriteJavaScriptImports(source) {
  return source.replace(
    /((?:from\s*|import\s*(?:\(\s*)?)["'])(\.{1,2}\/[^"']+)(["'])/g,
    (_match, prefix, specifier, suffix) =>
      `${prefix}${resolveModuleSpecifier(specifier)}${suffix}`,
  );
}

function rewriteDeclarationImports(source) {
  return source.replace(
    /((?:from\s*|import\s*(?:\(\s*)?)["'])(\.{1,2}\/[^"']+)(["'])/g,
    (_match, prefix, specifier, suffix) =>
      `${prefix}${resolveModuleSpecifier(specifier)}${suffix}`,
  );
}

async function emitJavaScript(sources) {
  await build({
    entryPoints: sources,
    outbase: sourceRoot,
    outdir: outputRoot,
    bundle: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    sourcemap: false,
    legalComments: "none",
    write: true,
  });

  await Promise.all(
    sources.map(async (sourcePath) => {
      const targetPath = outputPath(sourcePath);
      const compiled = await readFile(targetPath, "utf8");
      await writeFile(targetPath, rewriteJavaScriptImports(compiled));
    }),
  );
}

async function emitDeclarations() {
  execFileSync(
    process.execPath,
    [
      resolve(repositoryRoot, "node_modules/typescript/bin/tsc"),
      "--declaration",
      "--emitDeclarationOnly",
      "--noEmit",
      "false",
      "--rootDir",
      sourceRoot,
      "--outDir",
      resolve(outputRoot, "types"),
    ],
    { cwd: repositoryRoot, stdio: "inherit" },
  );

  const declarationRoot = resolve(outputRoot, "types");
  const declarations = await collectFiles(declarationRoot, ".d.ts");
  await Promise.all(
    declarations.map(async (path) => {
      const contents = await readFile(path, "utf8");
      await writeFile(path, rewriteDeclarationImports(contents));
    }),
  );
}

async function collectFiles(directory, suffix) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = resolve(directory, entry.name);
      return entry.isDirectory() ? collectFiles(path, suffix) : [path];
    }),
  );
  return nested.flat().filter((path) => path.endsWith(suffix));
}

async function writePackageFiles() {
  await mkdir(resolve(outputRoot, "bin"), { recursive: true });
  await copyFile(
    resolve(sourceRoot, "authoring/reader.css"),
    resolve(outputRoot, "authoring/reader.css"),
  );
  for (const name of ["build.mjs", "markdown.mjs"]) {
    const source = await readFile(
      resolve(sourceRoot, `authoring/${name}`),
      "utf8",
    );
    const rewritten = rewriteJavaScriptImports(source);
    await writeFile(resolve(outputRoot, `authoring/${name}`), rewritten);
  }
  const cli = [
    "#!/usr/bin/env node",
    'import { runCli } from "../authoring/build.mjs";',
    "",
    "runCli(process.argv.slice(2)).catch((error) => {",
    '  process.stderr.write("tutorial: " + error.message + "\\n");',
    "  process.exitCode = 1;",
    "});",
    "",
  ].join("\n");
  const cliPath = resolve(outputRoot, "bin/tutorial.mjs");
  await writeFile(cliPath, cli);
  await chmod(cliPath, 0o755);

  const packageJson = JSON.parse(
    await readFile(resolve(repositoryRoot, "package.json"), "utf8"),
  );
  const sourceRevision = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  }).trim();
  const hasLocalChanges = Boolean(
    execFileSync("git", ["status", "--porcelain"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    }).trim(),
  );
  await writeFile(
    resolve(outputRoot, "RELEASE.json"),
    `${JSON.stringify(
      {
        name: packageJson.name,
        version: packageJson.version,
        sourceRevision,
        sourceTreeDirty: hasLocalChanges,
      },
      null,
      2,
    )}\n`,
  );
  await copyModulePackageAssets({ repositoryRoot, outputRoot });
}

await rm(outputRoot, { recursive: true, force: true });
const sources = await collectTypeScript(sourceRoot);
await emitJavaScript(sources);
await emitDeclarations();
await writePackageFiles();
