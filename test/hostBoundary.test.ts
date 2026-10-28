import { expect, test } from "bun:test"
import { copyFile, mkdir, readdir, realpath, symlink, writeFile } from "node:fs/promises"
import { isBuiltin } from "node:module"
import { dirname, isAbsolute, join, relative, sep } from "node:path"
import { ENTRY_MODULES } from "../scripts/plugin-snapshot.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { scratchDirectories, sh } from "./execution.ts"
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
/** The stub every host package resolves to in the core type-check, so a probe's copy needs it. */
const HOST_PACKAGE_STUB = "test/coreHostPackages.d.ts"
/** The configuration `tsconfig.core.json` extends. */
const ROOT_TSCONFIG = "tsconfig.json"
/** Type declaration files, the only installed files core may resolve. */
const DECLARATION_FILE = /\.d\.[cm]?ts$/u
/** The `--traceResolution` lines opening and closing one resolution, `--listFiles` paths and errors. */
const TRACE_KEPT_LINES = "^(========|/)|error TS"
/** The containing file is the second capture. */
const TRACE_OPENED =
  /^======== Resolving (?:module|type reference directive) '(.+?)'(?: from|, containing file) '(.+?)'/u
/** The resolved file, when one was found, is the second capture. */
const TRACE_CLOSED =
  /^======== (?:Module name|Type reference directive) '(.+?)' was (?:successfully resolved to '(.+?)'|not resolved)/u
/** Silences every diagnostic in a module, which the resolution check must see through. */
const NO_CHECK = "// @ts-nocheck"
const PACKAGE_MANIFEST = "package.json"

const scratchDirectory = scratchDirectories("core-type-check-")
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

/** One module or type reference resolution the core type-check traced. */
interface Resolution {
  from: string
  name: string
  /** Undefined when no file resolved the name. */
  resolved: string | undefined
}

interface CoreTypeCheck {
  code: number
  errors: string[]
  /** Loaded `src` modules, relative to `src`. */
  checked: string[]
  /** Loaded files that are neither core modules nor non-host installed declarations. */
  strays: string[]
  /** `module: name` for each core resolution reaching neither a core module, a builtin nor a non-host installed declaration, ordered. */
  escapes: string[]
}

/**
 * Type-check core under `root` and judge every resolution a core module makes,
 * which diagnostics cannot hide: `// @ts-nocheck` silences the errors of a host
 * or unloadable import but never its resolution.
 */
async function coreTypeCheck(root: string): Promise<CoreTypeCheck> {
  const boundary = await coreBoundary()
  const hostRoots = boundary.hostPackages.map((key) => key.replace(PATHS_SUBPATH, ""))
  // tsc names every file by its resolved path, even through a linked node_modules.
  const source = join(await realpath(root), SOURCE_DIRECTORY)
  const dependencies = (await realpath(join(root, DEPENDENCY_DIRECTORY))) + sep
  // Keep only the trace's block delimiters, listed files and errors, so the output stays far below the pipe cap.
  const { code, output } = await sh(
    root,
    `set -o pipefail; bunx --no-install tsc --noEmit --listFiles --traceResolution -p ${CORE_TSCONFIG} | grep -E '${TRACE_KEPT_LINES}'`,
  )
  const lines = output.split("\n")
  const isCoreModule = (path: string) =>
    path.startsWith(source + sep) &&
    path.endsWith(CORE_MODULE_EXTENSION) &&
    isCore(relative(source, path), boundary)
  const isInstalledDeclaration = (path: string) =>
    path.startsWith(dependencies) &&
    DECLARATION_FILE.test(path) &&
    !hostRoots.some((host) => path.includes(`/${DEPENDENCY_DIRECTORY}/${host}/`))
  const reachesAllowedModule = ({ name, resolved }: Resolution) => {
    if (resolved === undefined) {
      return isBuiltin(name)
    }
    return isCoreModule(resolved) || isInstalledDeclaration(resolved)
  }
  const listed = lines.filter((line) => isAbsolute(line))
  return {
    code,
    errors: lines.filter((line) => line.includes("error TS")),
    checked: listed
      .filter((path) => path.startsWith(source + sep))
      .map((path) => relative(source, path)),
    strays: listed.filter((path) => !(isCoreModule(path) || isInstalledDeclaration(path))),
    escapes: traceResolutions(lines)
      .filter((resolution) => isCoreModule(resolution.from) && !reachesAllowedModule(resolution))
      .map(({ from, name }) => `${relative(source, from)}: ${name}`)
      .sort(compareCodeUnits),
  }
}

/** Pair each traced resolution's opening line with the outcome line closing it. */
function traceResolutions(lines: string[]): Resolution[] {
  const resolutions: Resolution[] = []
  let from: string | undefined
  for (const line of lines) {
    const [, , opener] = TRACE_OPENED.exec(line) ?? []
    const [, name, resolved] = TRACE_CLOSED.exec(line) ?? []
    if (opener !== undefined) {
      from = opener
    } else if (name !== undefined && from !== undefined) {
      resolutions.push({ from, name, resolved })
      from = undefined
    }
  }
  return resolutions
}

test(
  "core modules type-check and resolve only core modules, builtins and non-host installed declarations, with every host package and adapter unavailable",
  async () => {
    const { code, errors, checked, strays, escapes } = await coreTypeCheck(ROOT)
    expect({ code, errors, strays, escapes }).toEqual({
      code: 0,
      errors: [],
      strays: [],
      escapes: [],
    })
    expect(checked).toContain("sessions.ts")
    expect(checked).toContain("plugin.ts")
  },
  TYPE_CHECK_TIMEOUT_MS,
)

test(
  "a core module reaching a host package, an adapter or an unloadable file escapes the core type-check even under @ts-nocheck",
  async () => {
    const root = await scratchDirectory()
    await Promise.all(
      [CORE_TSCONFIG, ROOT_TSCONFIG, HOST_PACKAGE_STUB].map(async (path) => {
        await mkdir(dirname(join(root, path)), { recursive: true })
        await copyFile(join(ROOT, path), join(root, path))
      }),
    )
    await symlink(join(ROOT, DEPENDENCY_DIRECTORY), join(root, DEPENDENCY_DIRECTORY))
    const [adapter = ""] = (await coreBoundary()).adapters
    const probes: [string, string][] = [
      ["clean.ts", 'import { join } from "node:path"\nexport const joined = join("a", "b")'],
      ["typed.ts", `${NO_CHECK}\nexport type Host = typeof import("@opentui/core")`],
      ["sideEffect.ts", `${NO_CHECK}\nimport "@opencode/plugin"`],
      [
        "attributed.ts",
        `${NO_CHECK}\nimport { Plugin } from "./helper.dat" with { type: "ts" }\nexport { Plugin }`,
      ],
      ["adapter.ts", `${NO_CHECK}\nexport * from "./${adapter}/hostProbe.ts"`],
      [join(adapter, "hostProbe.ts"), "export const host = 1"],
    ]
    await Promise.all(
      probes.map(async ([module, text]) => {
        await mkdir(dirname(join(root, SOURCE_DIRECTORY, module)), { recursive: true })
        await writeFile(join(root, SOURCE_DIRECTORY, module), text)
      }),
    )
    const { code, escapes } = await coreTypeCheck(root)
    expect({ code, escapes }).toEqual({
      code: 0,
      escapes: [
        `adapter.ts: ./${adapter}/hostProbe.ts`,
        "attributed.ts: ./helper.dat",
        "sideEffect.ts: @opencode/plugin",
        "typed.ts: @opentui/core",
      ],
    })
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
