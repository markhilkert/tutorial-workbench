import type { AuthoringModule } from "../../authoring/modules.ts";
import { validatePagecraftRuntimeOptions } from "./options.ts";

const sourceExtension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const distributionPackage = sourceExtension === ".js";

export const pagecraftAuthorModule: AuthoringModule = {
  id: "pagecraft",
  version: "1",
  frameworkApiVersion: 1,
  runtimes: [
    { language: "sql", runtime: "pagecraft-sql", supportsCheck: false },
  ],
  browserEntry: new URL(`./browser${sourceExtension}`, import.meta.url),
  assets: [
    {
      outputName: "pagecraft.wasm",
      source: new URL("./pagecraft.wasm", import.meta.url),
    },
    {
      outputName: "pagecraft-LICENSE.txt",
      source: new URL(
        distributionPackage
          ? "./pagecraft-LICENSE.txt"
          : "../../../vendor/pagecraft/LICENSE",
        import.meta.url,
      ),
    },
  ],
  prepareBlock(block) {
    const options = validatePagecraftRuntimeOptions(block.runtimeOptions);
    return {
      sessionId: options.sessionId,
      lifetime: options.lifetime,
      seed: options.seed.map(({ id, name }) => ({ id, name })),
    };
  },
};
