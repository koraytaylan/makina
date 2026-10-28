import { readFile } from "node:fs/promises"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

export const ROOT = fileURLToPath(new URL("..", import.meta.url))
export const SOURCE_DIRECTORY = "src"
/** The single declaration of the core/adapter split: its excludes and host package `paths`. */
export const CORE_TSCONFIG = "tsconfig.core.json"
export const BIOME_CONFIG = "biome.json"
/** The Biome plugin the core override loads to refuse runtime loaders. */
export const CORE_LOADER_PLUGIN = "lint/coreRuntimeRequire.grit"
/** File names of every JavaScript or TypeScript module Bun can load, with or without JSX. */
export const MODULE_NAME_PATTERN = /\.[cm]?[jt]sx?$/u

/** The core/adapter split as `tsconfig.core.json` declares it. */
export interface CoreBoundary {
  /** Adapter directory names directly under `src`. */
  adapters: string[]
  /** Entry modules relative to `src`. */
  entries: string[]
  /** `paths` keys mapping every host package away from core. */
  hostPackages: string[]
}

export interface BiomeOverride {
  includes: string[]
  plugins?: string[]
  linter?: {
    rules?: { style?: { noRestrictedImports?: { options: { patterns: { group: string[] }[] } } } }
  }
}

export async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(join(ROOT, path), "utf8")) as T
}

export async function coreBoundary(): Promise<CoreBoundary> {
  const config = await readJson<{
    compilerOptions: { paths: Record<string, string[]> }
    exclude: string[]
  }>(CORE_TSCONFIG)
  const excluded = config.exclude.map((path) => relative(SOURCE_DIRECTORY, path))
  return {
    adapters: excluded.filter((path) => !MODULE_NAME_PATTERN.test(path)),
    entries: excluded.filter((path) => MODULE_NAME_PATTERN.test(path)),
    hostPackages: Object.keys(config.compilerOptions.paths),
  }
}

/** The adapter whose Biome override also covers the entries, so it may import their host packages. */
export async function entryHostAdapters(boundary: CoreBoundary): Promise<string[]> {
  const { overrides } = await readJson<{ overrides: BiomeOverride[] }>(BIOME_CONFIG)
  return boundary.adapters.filter((adapter) =>
    overrides.some(
      (override) =>
        override.includes.includes(`${SOURCE_DIRECTORY}/${adapter}/**`) &&
        boundary.entries.every((entry) =>
          override.includes.includes(`${SOURCE_DIRECTORY}/${entry}`),
        ),
    ),
  )
}
