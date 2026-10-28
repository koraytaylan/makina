import { expect, test } from "bun:test"
import { readdir, realpath } from "node:fs/promises"
import { isAbsolute, join, relative, sep } from "node:path"
import { ENTRY_MODULES } from "../scripts/plugin-snapshot.ts"
import { sh } from "./execution.ts"
import {
  BIOME_CONFIG,
  type BiomeOverride,
  CORE_LOADER_PLUGIN,
  CORE_TSCONFIG,
  type CoreBoundary,
  coreBoundary,
  entryHostAdapters,
  MODULE_NAME_PATTERN,
  ROOT,
  readJson,
  SOURCE_DIRECTORY,
} from "./hostBoundary.ts"

const SOURCE = join(ROOT, SOURCE_DIRECTORY)
/** Fewer core modules than this would mean the boundary checks almost nothing. */
const MINIMUM_CORE_MODULES = 50
/** Core modules end in this: plain TypeScript, so the core type-check covers each and none compiles JSX. */
const CORE_MODULE_EXTENSION = ".ts"
/** Relative specifiers into installed packages, which the package-name globs never match. */
const DEPENDENCY_GLOB = "**/node_modules/**"
const DEPENDENCY_DIRECTORY = "node_modules"
/** Core is flat in `src`, so any parent segment leaves it; absolute specifiers name any file. */
const OUTSIDE_SOURCE_GLOBS = ["..", "**/..", "**/../**", "/**"]
/** `.` and `./` load `src/index.ts`, the server entrypoint. */
const DIRECTORY_INDEX_GLOBS = [".", "./"]
/** The stub every host package resolves to in the core type-check, its one file outside `src`. */
const HOST_PACKAGE_STUB = "test/coreHostPackages.d.ts"
const PACKAGE_MANIFEST = "package.json"
/** Bound on the core type-check, well above its few seconds. */
const TYPE_CHECK_TIMEOUT_MS = 60_000
/** A trailing `*` in a tsconfig `paths` key, which spans every subpath. */
const PATHS_WILDCARD = /\*$/u
/** A trailing `/*` subpath wildcard, leaving the package root. */
const PATHS_SUBPATH = /\/\*$/u

/** Every specifier spelling of the entrypoints and of the package's own name, which loads them. */
async function entryGlobs(boundary: CoreBoundary): Promise<string[]> {
  const { name } = await readJson<{ name: string }>(PACKAGE_MANIFEST)
  return [
    name,
    `${name}/**`,
    ...DIRECTORY_INDEX_GLOBS,
    ...boundary.entries.flatMap((entry) => {
      const stem = entry.replace(MODULE_NAME_PATTERN, "")
      return [`**/${stem}`, `**/${stem}.*`]
    }),
  ]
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
  "core modules type-check, load no host declarations and list no file outside src but the host stub with every host package and adapter unavailable",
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
    // tsc lists installed declarations by their resolved path, even through a linked node_modules.
    const dependencies = (await realpath(join(ROOT, DEPENDENCY_DIRECTORY))) + sep
    expect(
      listed.filter(
        (line) =>
          isAbsolute(line) &&
          !line.startsWith(SOURCE + sep) &&
          !line.startsWith(dependencies) &&
          line !== join(ROOT, HOST_PACKAGE_STUB),
      ),
    ).toEqual([])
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
    ...OUTSIDE_SOURCE_GLOBS,
    ...(await entryGlobs(boundary)),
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
