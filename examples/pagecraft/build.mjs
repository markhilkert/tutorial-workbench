import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { PAGECRAFT_ENGINE_DIGEST } from "../../src/modules/pagecraft/session.ts";

const [outputArgument, ...extraArguments] = process.argv.slice(2);
if (!outputArgument || extraArguments.length > 0) {
  throw new Error("Usage: node examples/pagecraft/build.mjs <outputDir>");
}

const exampleDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(exampleDirectory, "../..");
const outputDirectory = resolve(outputArgument);
const engineBytes = await readFile(
  join(repositoryRoot, "src/modules/pagecraft/pagecraft.wasm"),
);
const engineDigest = createHash("sha256").update(engineBytes).digest("hex");
if (engineDigest !== PAGECRAFT_ENGINE_DIGEST) {
  throw new Error(
    "Bundled Pagecraft engine does not match its declared digest.",
  );
}
const pagecraftLicense = await readFile(
  join(repositoryRoot, "vendor/pagecraft/LICENSE"),
  "utf8",
);

const bundled = await build({
  absWorkingDir: repositoryRoot,
  entryPoints: ["examples/pagecraft/main.ts"],
  outfile: "pagecraft-example.js",
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: "es2022",
  sourcemap: false,
  legalComments: "eof",
  minify: true,
  metafile: true,
  loader: { ".wasm": "base64" },
});
const html = await readFile(join(exampleDirectory, "index.html"));
const thirdPartyNotices = await buildThirdPartyNotices(
  bundled.metafile.inputs,
  pagecraftLicense,
);

await mkdir(outputDirectory, { recursive: true });
await Promise.all([
  writeFile(join(outputDirectory, "index.html"), html),
  writeFile(
    join(outputDirectory, "pagecraft-example.js"),
    bundled.outputFiles[0].contents,
  ),
  writeFile(
    join(outputDirectory, "THIRD-PARTY-NOTICES.txt"),
    thirdPartyNotices,
  ),
]);

async function buildThirdPartyNotices(inputs, pagecraftLicenseText) {
  const packageDirectories = new Set();
  for (const input of Object.keys(inputs)) {
    const relativeInput = isAbsolute(input)
      ? relative(repositoryRoot, input)
      : input;
    const segments = relativeInput.replaceAll("\\", "/").split("/");
    for (let index = 0; index < segments.length; index += 1) {
      if (segments[index] !== "node_modules" || !segments[index + 1]) continue;
      const packageEnd = segments[index + 1].startsWith("@")
        ? index + 3
        : index + 2;
      if (packageEnd > segments.length) continue;
      packageDirectories.add(
        join(repositoryRoot, ...segments.slice(0, packageEnd)),
      );
    }
  }

  const notices = [`Pagecraft engine\n\n${pagecraftLicenseText.trim()}`];
  const packages = await Promise.all(
    [...packageDirectories].map(async (directory) => {
      const manifest = JSON.parse(
        await readFile(join(directory, "package.json"), "utf8"),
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
      const licenseText = await readFile(join(directory, licenseFile), "utf8");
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
  notices.push(...packages.map(({ text }) => text));
  return `${notices.join("\n\n---\n\n")}\n`;
}
