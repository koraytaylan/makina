import { expect, test } from "bun:test"
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { ENTRY_MODULES } from "../scripts/plugin-snapshot.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { scratchDirectories, sh } from "./execution.ts"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const SOURCE_DIRECTORY = "src"
const SOURCE = join(ROOT, SOURCE_DIRECTORY)
/** The single declaration of the core/adapter split: its excludes and host package `paths`. */
const CORE_TSCONFIG = "tsconfig.core.json"
const BIOME_CONFIG = "biome.json"
/** The Biome plugin the core override loads to refuse runtime loaders. */
const CORE_LOADER_PLUGIN = "lint/coreRuntimeRequire.grit"
const BIOME = join(ROOT, "node_modules", ".bin", "biome")
/** Fewer core modules than this would mean the boundary checks almost nothing. */
const MINIMUM_CORE_MODULES = 50
/** File names of every JavaScript or TypeScript module Bun can load, with or without JSX. */
const MODULE_NAME_PATTERN = /\.[cm]?[jt]sx?$/u
/** Core modules end in this: plain TypeScript, so the core type-check covers each and none compiles JSX. */
const CORE_MODULE_EXTENSION = ".ts"
/** Relative specifiers into installed packages, which the package-name globs never match. */
const DEPENDENCY_GLOB = "**/node_modules/**"
/** Bound on the core type-check, well above its few seconds. */
const TYPE_CHECK_TIMEOUT_MS = 60_000
/** A trailing `*` in a tsconfig `paths` key, which spans every subpath. */
const PATHS_WILDCARD = /\*$/u
/** A trailing `/*` subpath wildcard, leaving the package root. */
const PATHS_SUBPATH = /\/\*$/u
/** Loads a core module may make, and near-miss names that are no loader. */
const LITERAL_LOADS = [
  'const specifier = "./noop.ts"',
  'export const literal = import("./noop.ts")',
  'export const required = "requireX"',
  "export class Built { constructor() { this.made = 1 } }",
  "export const plain = { require: 1, constructorName: 2 }",
]
/** Each way to reach a module at runtime around the import boundary, one per line. */
const RUNTIME_LOADS = [
  "export const computed = import(specifier)",
  'export const direct = require("./noop.ts")',
  "export const aliased = require",
  'export const called = require.call(undefined, "./noop.ts")',
  'export const meta = import.meta.require("./noop.ts")',
  'export const commonJs = module.require("./noop.ts")',
  "export const main = process.mainModule",
  "export const created = createRequire(import.meta.url)",
  'export const constructed = new Function("return 1")',
  "export const indirect = (() => undefined).constructor",
  'export const named = module["require"]',
  "export const looked = self[specifier]",
  'export { createRequire } from "node:module"',
  'export { runInThisContext } from "node:vm"',
  "export const { require: bound } = import.meta",
  "export const { mainModule } = process",
  ";({ require: assigned } = module)",
  ";({ createRequire } = module)",
  "export const exposed = { Function }",
  "export const metaKeyed = import.meta[specifier]",
  "export const processKeyed = process[specifier]",
  "export const reflected = Reflect.get(module, specifier)",
  'export const spelled = Object.getOwnPropertyDescriptor(import.meta, "require")',
  "export const templated = Object.getOwnPropertyDescriptor(import.meta, `constructor`)",
  'export const worker = new Worker(new URL("./opencode/plugin.ts", import.meta.url))',
  "export const shared = new SharedWorker(specifier)",
  "export const plugged = Bun.plugin",
]
/** A core module reaching a host package by a relative path into the installed packages. */
const DEPENDENCY_PATH_LOAD = 'import "../node_modules/@opentui/solid/scripts/preload.js"'
/** The scratch module each lint probe writes into core and into every adapter directory. */
const PROBE_MODULE = "hostProbe.ts"

const scratchDirectory = scratchDirectories("host-boundary-")

/** The core/adapter split as `tsconfig.core.json` declares it. */
interface CoreBoundary {
  /** Adapter directory names directly under `src`. */
  adapters: string[]
  /** Entry modules relative to `src`. */
  entries: string[]
  /** `paths` keys mapping every host package away from core. */
  hostPackages: string[]
}

interface BiomeOverride {
  includes: string[]
  plugins?: string[]
  linter?: {
    rules?: { style?: { noRestrictedImports?: { options: { patterns: { group: string[] }[] } } } }
  }
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(join(ROOT, path), "utf8")) as T
}

async function coreBoundary(): Promise<CoreBoundary> {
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

function isCore(module: string, boundary: CoreBoundary): boolean {
  const [first] = module.split(sep)
  return !(boundary.adapters.includes(first ?? "") || boundary.entries.includes(module))
}

/** The Biome glob for a tsconfig `paths` key: a trailing `*` spans every subpath. */
function biomeGlob(pathsKey: string): string {
  return pathsKey.replace(PATHS_WILDCARD, "**")
}

function adapterGlob(adapter: string): string {
  return `**/${adapter}/**`
}

/** The adapter whose Biome override also covers the entries, so it may import their host packages. */
async function entryHostAdapters(boundary: CoreBoundary): Promise<string[]> {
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

function restrictedGroups(override: BiomeOverride | undefined): string[] {
  const patterns = override?.linter?.rules?.style?.noRestrictedImports?.options.patterns ?? []
  return patterns.flatMap((pattern) => pattern.group)
}

/** Every `src` module path relative to `src`, from the directory listing alone. */
async function sourceModules(): Promise<string[]> {
  const entries = await readdir(SOURCE, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile() && MODULE_NAME_PATTERN.test(entry.name))
    .map((entry) => relative(SOURCE, join(entry.parentPath, entry.name)))
}

test(
  "core modules type-check and load no host declarations with every host package and adapter unavailable",
  async () => {
    const boundary = await coreBoundary()
    const hostRoots = boundary.hostPackages.map((key) => key.replace(PATHS_SUBPATH, ""))
    const { code, output } = await sh(
      ROOT,
      `bunx --no-install tsc --noEmit --listFiles -p ${CORE_TSCONFIG}`,
    )
    expect({
      code,
      errors: output.split("\n").filter((line) => line.includes("error TS")),
    }).toEqual({ code: 0, errors: [] })
    const listed = output.split("\n")
    expect(
      listed.filter((line) => hostRoots.some((host) => line.includes(`/node_modules/${host}/`))),
    ).toEqual([])
    const checked = listed
      .filter((line) => line.startsWith(SOURCE))
      .map((line) => relative(SOURCE, line))
    expect(checked).toContain("sessions.ts")
    expect(checked).toContain("plugin.ts")
    expect(checked.filter((module) => !isCore(module, boundary))).toEqual([])
  },
  TYPE_CHECK_TIMEOUT_MS,
)

test("core holds only plain TypeScript modules, so none escapes the core type-check or compiles JSX, and spans the shared modules", async () => {
  const boundary = await coreBoundary()
  const modules = await sourceModules()
  expect(boundary.entries).toEqual([...ENTRY_MODULES])
  for (const entry of ENTRY_MODULES) {
    expect(modules).toContain(entry)
  }
  const core = modules.filter((module) => isCore(module, boundary))
  expect(core).toContain("sessions.ts")
  expect(core).toContain("plugin.ts")
  expect(core.length).toBeGreaterThan(MINIMUM_CORE_MODULES)
  expect(core.filter((module) => !module.endsWith(CORE_MODULE_EXTENSION))).toEqual([])
})

test("Biome restricts core and each adapter to exactly the split tsconfig.core.json declares", async () => {
  const boundary = await coreBoundary()
  const { overrides } = await readJson<{ overrides: BiomeOverride[] }>(BIOME_CONFIG)
  const core = overrides.find((override) => override.plugins?.includes(`./${CORE_LOADER_PLUGIN}`))
  expect(core?.includes).toEqual([
    `${SOURCE_DIRECTORY}/**`,
    ...boundary.adapters.map((adapter) => `!${SOURCE_DIRECTORY}/${adapter}/**`),
    ...boundary.entries.map((entry) => `!${SOURCE_DIRECTORY}/${entry}`),
  ])
  expect(restrictedGroups(core)).toEqual([
    ...boundary.hostPackages.map(biomeGlob),
    DEPENDENCY_GLOB,
    ...boundary.adapters.map(adapterGlob),
  ])
  const entryHosts = await entryHostAdapters(boundary)
  expect(entryHosts).toHaveLength(1)
  for (const adapter of boundary.adapters) {
    const own = overrides.find((override) =>
      override.includes.includes(`${SOURCE_DIRECTORY}/${adapter}/**`),
    )
    const forbidden = boundary.adapters.filter((other) => other !== adapter).map(adapterGlob)
    // Only the adapter owning the entries may import the host packages the entries load.
    if (!entryHosts.includes(adapter)) {
      forbidden.unshift(...boundary.hostPackages.map(biomeGlob), DEPENDENCY_GLOB)
    }
    expect(restrictedGroups(own)).toEqual(forbidden)
  }
})

interface ProbeDiagnostic {
  path: string
  line: number
}

/**
 * Lint `lines` as one module in core and in every adapter directory of a scratch
 * copy of the Biome configuration with only `rule` enabled, returning the exit
 * code and each diagnostic's location ordered by path and line.
 */
async function lintProbe(rule: string, lines: string[]) {
  const boundary = await coreBoundary()
  const root = await scratchDirectory()
  const probes = [
    join(SOURCE_DIRECTORY, PROBE_MODULE),
    ...boundary.adapters.map((adapter) => join(SOURCE_DIRECTORY, adapter, PROBE_MODULE)),
  ]
  await Promise.all([
    ...[BIOME_CONFIG, CORE_LOADER_PLUGIN].map(async (path) => {
      await mkdir(dirname(join(root, path)), { recursive: true })
      await copyFile(join(ROOT, path), join(root, path))
    }),
    ...probes.map(async (probe) => {
      await mkdir(dirname(join(root, probe)), { recursive: true })
      await writeFile(join(root, probe), lines.join("\n"))
    }),
  ])
  const { code, output } = await sh(
    root,
    `${BIOME} lint --only=${rule} --vcs-enabled=false --reporter=json ${SOURCE_DIRECTORY}`,
  )
  const report = output.split("\n").find((line) => line.startsWith("{"))
  const { diagnostics } = JSON.parse(report ?? "{}") as {
    diagnostics?: { location: { path: string; start: { line: number } } }[]
  }
  const located = (diagnostics ?? [])
    .map(({ location }): ProbeDiagnostic => ({ path: location.path, line: location.start.line }))
    .sort((left, right) => compareCodeUnits(left.path, right.path) || left.line - right.line)
  return { boundary, code, diagnostics: located, probes }
}

test("each runtime loader in a core module fails lint once, while adapters may use them", async () => {
  const { code, diagnostics, probes } = await lintProbe("plugin", [
    ...LITERAL_LOADS,
    ...RUNTIME_LOADS,
  ])
  expect({ code, diagnostics }).toEqual({
    code: 1,
    diagnostics: RUNTIME_LOADS.map((_, index) => ({
      path: probes[0],
      line: LITERAL_LOADS.length + index + 1,
    })),
  })
})

test("a relative import into the installed packages fails lint in core and in every adapter but the entries' host", async () => {
  const { boundary, code, diagnostics, probes } = await lintProbe("style/noRestrictedImports", [
    DEPENDENCY_PATH_LOAD,
  ])
  const entryHosts = await entryHostAdapters(boundary)
  const allowed = boundary.adapters
    .filter((adapter) => entryHosts.includes(adapter))
    .map((adapter) => join(SOURCE_DIRECTORY, adapter, PROBE_MODULE))
  expect(allowed).toHaveLength(1)
  expect({ code, diagnostics }).toEqual({
    code: 1,
    diagnostics: probes
      .filter((probe) => !allowed.includes(probe))
      .sort(compareCodeUnits)
      .map((path) => ({ path, line: 1 })),
  })
})
