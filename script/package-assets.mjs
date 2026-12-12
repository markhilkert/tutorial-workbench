import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep, win32 } from "node:path";

function fail(message) {
  throw new Error(message);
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

function portableSegments(path, context) {
  if (
    typeof path !== "string" ||
    path.trim() !== path ||
    path === "" ||
    isAbsolute(path) ||
    win32.isAbsolute(path) ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.includes(":")
  ) {
    fail(`${context} must be a portable relative path.`);
  }
  const segments = path.split("/");
  if (
    segments.some(
      (segment) =>
        !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segment) ||
        segment === "." ||
        segment === "..",
    )
  ) {
    fail(`${context} must be a portable relative path.`);
  }
  return segments;
}

async function findManifests(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const declarations = entries
    .filter((entry) => entry.name === "package-assets.json" && entry.isFile())
    .map((entry) => resolve(directory, entry.name));
  const nested = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => findManifests(resolve(directory, entry.name))),
  );
  return [...declarations, ...nested.flat()];
}

async function loadDeclarations(repositoryRoot, modulesRoot) {
  const manifestPaths = await findManifests(modulesRoot);
  const assets = [];
  for (const manifestPath of manifestPaths.sort()) {
    const manifestName = relative(repositoryRoot, manifestPath)
      .split(sep)
      .join("/");
    let manifest;
    try {
      manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    } catch {
      fail(
        `Module package asset manifest "${manifestName}" must be valid JSON.`,
      );
    }
    if (
      typeof manifest !== "object" ||
      manifest === null ||
      Array.isArray(manifest) ||
      Object.keys(manifest).length !== 1 ||
      !Array.isArray(manifest.assets) ||
      manifest.assets.length === 0
    ) {
      fail(
        `Module package asset manifest "${manifestName}" must declare assets.`,
      );
    }
    for (const asset of manifest.assets) {
      if (
        typeof asset !== "object" ||
        asset === null ||
        Array.isArray(asset) ||
        Object.keys(asset).length !== 2 ||
        !Object.hasOwn(asset, "source") ||
        !Object.hasOwn(asset, "destination")
      ) {
        fail(`Module package asset in "${manifestName}" is invalid.`);
      }
      const sourceSegments = portableSegments(
        asset.source,
        `Source in "${manifestName}"`,
      );
      const destinationSegments = portableSegments(
        asset.destination,
        `Destination in "${manifestName}"`,
      );
      const sourcePath = resolve(repositoryRoot, ...sourceSegments);
      let realSourcePath;
      try {
        realSourcePath = await realpath(sourcePath);
      } catch {
        fail(
          `Module package asset source in "${manifestName}" could not be read.`,
        );
      }
      if (!isInside(repositoryRoot, realSourcePath)) {
        fail(
          `Module package asset source in "${manifestName}" escapes the repository.`,
        );
      }
      let sourceStat;
      try {
        sourceStat = await stat(realSourcePath);
      } catch {
        fail(
          `Module package asset source in "${manifestName}" could not be read.`,
        );
      }
      if (!sourceStat.isFile()) {
        fail(
          `Module package asset source in "${manifestName}" must be a file.`,
        );
      }
      assets.push({
        destination: asset.destination,
        destinationSegments,
        bytes: await readFile(realSourcePath),
      });
    }
  }
  return assets;
}

async function validateDestinations(assets, outputRoot) {
  const destinations = new Map();
  for (const asset of assets) {
    const key = asset.destination.toLocaleLowerCase("en-US");
    if (destinations.has(key)) {
      fail(
        `Duplicate module package asset destination "${asset.destination}".`,
      );
    }
    destinations.set(key, asset.destination);
    asset.destinationPath = resolve(outputRoot, ...asset.destinationSegments);
    if (!isInside(outputRoot, asset.destinationPath)) {
      fail(
        `Module package asset destination "${asset.destination}" escapes the package.`,
      );
    }
  }

  const ordered = [...destinations.keys()].sort();
  for (let index = 0; index < ordered.length - 1; index += 1) {
    if (ordered[index + 1].startsWith(`${ordered[index]}/`)) {
      fail(
        `Conflicting module package asset destination "${destinations.get(ordered[index])}".`,
      );
    }
  }

  for (const asset of assets) {
    let directory = dirname(asset.destinationPath);
    while (directory !== outputRoot && isInside(outputRoot, directory)) {
      try {
        const entry = await lstat(directory);
        if (entry.isSymbolicLink() || !entry.isDirectory()) {
          fail(
            `Module package asset destination "${asset.destination}" conflicts with package output.`,
          );
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      directory = dirname(directory);
    }
    try {
      await lstat(asset.destinationPath);
      fail(
        `Module package asset destination "${asset.destination}" already exists.`,
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

export async function copyModulePackageAssets({ repositoryRoot, outputRoot }) {
  const realRepositoryRoot = await realpath(repositoryRoot);
  const realOutputRoot = await realpath(outputRoot);
  const outputStat = await lstat(outputRoot);
  if (outputStat.isSymbolicLink() || !outputStat.isDirectory()) {
    fail("Package output must be a real directory.");
  }
  const modulesRoot = await realpath(
    resolve(realRepositoryRoot, "src/modules"),
  );
  if (!isInside(realRepositoryRoot, modulesRoot)) {
    fail("Module package assets must be declared within the repository.");
  }

  const assets = await loadDeclarations(realRepositoryRoot, modulesRoot);
  await validateDestinations(assets, realOutputRoot);
  for (const asset of assets) {
    await mkdir(dirname(asset.destinationPath), { recursive: true });
    await writeFile(asset.destinationPath, asset.bytes, { flag: "wx" });
  }
}
