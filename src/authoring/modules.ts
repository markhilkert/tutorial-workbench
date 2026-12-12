import type { WorkbenchRuntime } from "../workbench/types.ts";
import type { BuiltModuleBlock } from "./manifest.ts";

export const FRAMEWORK_MODULE_API_VERSION = 1;

export type ModuleJsonValue =
  | null
  | boolean
  | number
  | string
  | ModuleJsonValue[]
  | { [key: string]: ModuleJsonValue };

export type ModuleBlockKind = "example" | "exercise" | "lab";

export interface RuntimeCombination {
  language: string;
  runtime: string;
  supportsCheck: boolean;
}

export interface AuthoredModuleBlock {
  id: string;
  title: string;
  kind: ModuleBlockKind;
  language: string;
  runtime: string;
  sourceReference: string;
  source: string;
  runtimeOptions: unknown;
  exerciseRevision?: number;
  checkRevision?: number;
}

export interface ModuleAsset {
  outputName: string;
  source: URL;
}

export interface ModuleBuildContext {
  readFile(reference: string): Promise<string>;
}

export interface AuthoringModule {
  id: string;
  version: string;
  frameworkApiVersion: number;
  runtimes: readonly RuntimeCombination[];
  browserEntry: URL;
  assets?: readonly ModuleAsset[];
  prepareBlock(
    block: AuthoredModuleBlock,
    context: ModuleBuildContext,
  ): ModuleJsonValue | Promise<ModuleJsonValue>;
}

export interface BrowserModuleBlock {
  block: BuiltModuleBlock;
  resultElement: HTMLElement;
}

export interface MountedBrowserModuleBlock {
  runtime: WorkbenchRuntime;
  describeResultForChat?(): string;
  dispose(): void;
}

export interface BrowserCourseModule {
  mountBlock(options: BrowserModuleBlock): MountedBrowserModuleBlock;
  dispose(): void;
}

export interface BrowserRuntimeModule {
  id: string;
  version: string;
  frameworkApiVersion: number;
  courseNotices?: readonly string[];
  createCourse(options: {
    courseId: string;
    revision: number;
    loadAssetBytes(name: string): Promise<Uint8Array>;
  }): BrowserCourseModule;
}
