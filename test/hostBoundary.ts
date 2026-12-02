import { readdir, readFile } from "node:fs/promises"
import { basename, dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { shellQuote } from "@makina/core/execution.ts"
import { sh } from "@makina/core/test/execution.ts"

const PACKAGE_MANIFEST = "package.json"
/** A trailing `*` in a tsconfig `paths` key or a workspace pattern, which spans every subpath. */
const TRAILING_WILDCARD = /\*$/u

export const ROOT = fileURLToPath(new URL("..", import.meta.url))
/** The single declaration of the core/host split: its one included directory and host package `paths`. */
export const CORE_TSCONFIG = "tsconfig.core.json"
export const BIOME_CONFIG = "biome.json"
/** The Biome plugin the core override loads to refuse runtime loaders. */
export const CORE_LOADER_PLUGIN = "lint/coreRuntimeRequire.grit"
/** File names of every JavaScript or TypeScript module Bun can load, with or without JSX. */
export const MODULE_NAME_PATTERN = /\.[cm]?[jt]sx?$/u
/** Relative specifiers into installed packages, which the package-name globs never match. */
export const DEPENDENCY_GLOB = "**/node_modules/**"

/** The core/host split as `tsconfig.core.json` declares it. */
export interface CoreBoundary {
  /** Core's source directory relative to the root: the only path the core type-check includes. */
  source: string
  /** Paths the core type-check excludes, which must be none. */
  excluded: string[]
  /** `paths` keys mapping every host and workspace package away from core. */
  hostPackages: string[]
}

/** One workspace package as its manifest declares it. */
export interface WorkspacePackage {
  /** Its directory relative to the root. */
  directory: string
  name: string
  /** Every package it declares: dependencies, peer and development dependencies. */
  declared: string[]
  /** `exports` subpaths mapped to their targets. */
  exports: Record<string, string>
}

/** A host's packages: one package no other host package depends on, with the host packages it depends on. */
export interface HostGroup {
  packages: WorkspacePackage[]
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
    include: string[]
    exclude?: string[]
  }>(CORE_TSCONFIG)
  const [source = "", ...more] = config.include
  if (more.length > 0) {
    throw new Error(`${CORE_TSCONFIG} must include exactly one directory: ${config.include}`)
  }
  return {
    source,
    excluded: config.exclude ?? [],
    hostPackages: Object.keys(config.compilerOptions.paths),
  }
}

/** Every module in core's source directory, relative to it, from the directory listing alone. */
export async function sourceModules(): Promise<string[]> {
  const source = join(ROOT, (await coreBoundary()).source)
  const entries = await readdir(source, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile() && MODULE_NAME_PATTERN.test(entry.name))
    .map((entry) => relative(source, join(entry.parentPath, entry.name)))
    .sort(compareCodeUnits)
}

/** Every workspace package, ordered by directory, from the root manifest's workspace patterns. */
export async function workspacePackages(): Promise<WorkspacePackage[]> {
  const { workspaces } = await readJson<{ workspaces: string[] }>(PACKAGE_MANIFEST)
  const directories = await Promise.all(
    workspaces.map(async (pattern) => {
      const parent = pattern.replace(TRAILING_WILDCARD, "")
      const entries = await readdir(join(ROOT, parent), { withFileTypes: true })
      return entries.filter((entry) => entry.isDirectory()).map((entry) => join(parent, entry.name))
    }),
  )
  return Promise.all(
    directories
      .flat()
      .sort(compareCodeUnits)
      .map(async (directory) => {
        const manifest = await readJson<{
          name: string
          dependencies?: Record<string, string>
          peerDependencies?: Record<string, string>
          devDependencies?: Record<string, string>
          exports?: Record<string, string>
        }>(join(directory, PACKAGE_MANIFEST))
        const declared = [
          manifest.dependencies,
          manifest.peerDependencies,
          manifest.devDependencies,
        ].flatMap((record) => Object.keys(record ?? {}))
        return { directory, name: manifest.name, declared, exports: manifest.exports ?? {} }
      }),
  )
}

/** Whether a tsconfig `paths` key maps the package `name`. */
export function pathsKeyMatches(pathsKey: string, name: string): boolean {
  if (TRAILING_WILDCARD.test(pathsKey)) {
    return name.startsWith(pathsKey.replace(TRAILING_WILDCARD, ""))
  }
  return pathsKey === name
}

/** The package owning core's source directory. */
export function corePackage(boundary: CoreBoundary, packages: WorkspacePackage[]) {
  return packages.find((workspace) => workspace.directory === dirname(boundary.source))
}

/** The hosts: each non-core package no other non-core package depends on, with its non-core workspace dependencies. */
export function hostGroups(boundary: CoreBoundary, packages: WorkspacePackage[]): HostGroup[] {
  const core = corePackage(boundary, packages)
  const hosts = packages.filter((workspace) => workspace !== core)
  const dependedOn = new Set(hosts.flatMap((host) => host.declared))
  return hosts
    .filter((host) => !dependedOn.has(host.name))
    .map((root) => ({
      packages: [root, ...hosts.filter((host) => root.declared.includes(host.name))],
    }))
}

/** The host packages that are no workspace package: what only a host may import. */
export function externalHostPackages(boundary: CoreBoundary, packages: WorkspacePackage[]) {
  return boundary.hostPackages.filter(
    (key) => !packages.some((workspace) => pathsKeyMatches(key, workspace.name)),
  )
}

/** The Biome glob for a tsconfig `paths` key: a trailing `*` spans every subpath. */
export function biomeGlob(pathsKey: string): string {
  return pathsKey.replace(TRAILING_WILDCARD, "**")
}

/** A relative or absolute specifier through a workspace package's directory. */
export function directoryGlob(workspace: WorkspacePackage): string {
  return `**/${basename(workspace.directory)}/**`
}

/** Every specifier spelling that reaches a workspace package: its name, a subpath, or its directory. */
export function packageGlobs(workspace: WorkspacePackage): string[] {
  return [workspace.name, `${workspace.name}/**`, directoryGlob(workspace)]
}

/**
 * What the code of a host group, or of core outside its source, must never
 * import: every workspace package outside the group and core, and, unless the
 * group declares one, every external host package and the installed packages.
 */
export function forbiddenImports(
  boundary: CoreBoundary,
  packages: WorkspacePackage[],
  group: WorkspacePackage[],
): string[] {
  const core = corePackage(boundary, packages)
  const external = externalHostPackages(boundary, packages)
  const declaresHost = group.some((workspace) =>
    workspace.declared.some((name) => external.some((key) => pathsKeyMatches(key, name))),
  )
  const others = packages
    .filter((workspace) => workspace !== core && !group.includes(workspace))
    .flatMap(packageGlobs)
  if (declaresHost) {
    return others
  }
  return [...external.map(biomeGlob), DEPENDENCY_GLOB, ...others]
}

export function restrictedGroups(override: BiomeOverride | undefined): string[] {
  const patterns = override?.linter?.rules?.style?.noRestrictedImports?.options.patterns ?? []
  return patterns.flatMap((pattern) => pattern.group)
}

/** The override whose includes are exactly `includes`, the one Biome applies to that code. */
export async function overrideFor(includes: string[]): Promise<BiomeOverride | undefined> {
  const { overrides } = await readJson<{ overrides: BiomeOverride[] }>(BIOME_CONFIG)
  return overrides.find(
    (override) =>
      override.includes.length === includes.length &&
      override.includes.every((include, index) => include === includes[index]),
  )
}

/** The Biome includes of a host group: every file of each of its packages. */
export function groupIncludes(group: HostGroup): string[] {
  return group.packages.map((workspace) => `${workspace.directory}/**`)
}

/** The Biome includes of core outside its source: the rest of its package. */
export function coreRestIncludes(boundary: CoreBoundary): string[] {
  return [`${dirname(boundary.source)}/**`, `!${boundary.source}/**`]
}

/**
 * Type-check core under `root` with its file list and resolution trace, and answer the check's exit
 * code with the trace's kept lines: those opening and closing one resolution, the listed files and
 * the errors. The trace goes through `file`, never the pipe: even filtered, it grows with every core
 * module and outgrew the pipe's cap.
 */
export async function coreTypeTrace(
  root: string,
  file: string,
): Promise<{ code: number; lines: string[] }> {
  const kept = "^(========|/)|error TS"
  const { code } = await sh(
    root,
    `set -o pipefail; bunx --no-install tsc --noEmit --listFiles --traceResolution -p ${CORE_TSCONFIG} | grep -E '${kept}' > ${shellQuote(file)}`,
  )
  return { code, lines: (await readFile(file, "utf8")).split("\n") }
}
