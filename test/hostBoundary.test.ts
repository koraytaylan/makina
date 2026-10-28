import { expect, test } from "bun:test"
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { ENTRY_MODULES } from "../scripts/plugin-snapshot.ts"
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
/** File names of TypeScript modules, with or without JSX. */
const MODULE_NAME_PATTERN = /\.tsx?$/u
/** Bound on the core type-check, well above its few seconds. */
const TYPE_CHECK_TIMEOUT_MS = 60_000
/** A trailing `*` in a tsconfig `paths` key, which spans every subpath. */
const PATHS_WILDCARD = /\*$/u
/** A trailing `/*` subpath wildcard, leaving the package root. */
const PATHS_SUBPATH = /\/\*$/u
/** The import a core module may not make: one whose specifier is computed at runtime. */
const COMPUTED_IMPORT = "export const computed = import(specifier)"
/** A module importing one literal and one computed specifier; only the computed one may be refused. */
const DYNAMIC_IMPORT_PROBE = [
  'const specifier = "./noop.ts"',
  'export const literal = import("./noop.ts")',
  COMPUTED_IMPORT,
]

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

test("core contains no JSX modules and spans the shared modules", async () => {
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
  expect(core.filter((module) => module.endsWith(".tsx"))).toEqual([])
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
    ...boundary.adapters.map(adapterGlob),
  ])
  for (const adapter of boundary.adapters) {
    const own = overrides.find((override) =>
      override.includes.includes(`${SOURCE_DIRECTORY}/${adapter}/**`),
    )
    const others = boundary.adapters.filter((other) => other !== adapter).map(adapterGlob)
    expect(restrictedGroups(own)).toEqual(expect.arrayContaining(others))
  }
})

test("a core module importing a computed specifier fails lint, while adapters may", async () => {
  const boundary = await coreBoundary()
  const root = await scratchDirectory()
  const probes = [
    join(SOURCE_DIRECTORY, "hostProbe.ts"),
    ...boundary.adapters.map((adapter) => join(SOURCE_DIRECTORY, adapter, "hostProbe.ts")),
  ]
  await Promise.all([
    ...[BIOME_CONFIG, CORE_LOADER_PLUGIN].map(async (path) => {
      await mkdir(dirname(join(root, path)), { recursive: true })
      await copyFile(join(ROOT, path), join(root, path))
    }),
    ...probes.map(async (probe) => {
      await mkdir(dirname(join(root, probe)), { recursive: true })
      await writeFile(join(root, probe), DYNAMIC_IMPORT_PROBE.join("\n"))
    }),
  ])
  const { code, output } = await sh(
    root,
    `${BIOME} lint --only=plugin --vcs-enabled=false --reporter=json ${SOURCE_DIRECTORY}`,
  )
  const report = output.split("\n").find((line) => line.startsWith("{"))
  const { diagnostics } = JSON.parse(report ?? "{}") as {
    diagnostics?: { category: string; location: { path: string; start: { line: number } } }[]
  }
  expect({
    code,
    diagnostics: diagnostics?.map(({ category, location }) => ({
      category,
      path: location.path,
      line: location.start.line,
    })),
  }).toEqual({
    code: 1,
    diagnostics: [
      {
        category: "plugin",
        path: probes[0],
        line: DYNAMIC_IMPORT_PROBE.indexOf(COMPUTED_IMPORT) + 1,
      },
    ],
  })
})
