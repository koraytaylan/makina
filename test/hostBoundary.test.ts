import { expect, test } from "bun:test"
import { copyFile, mkdir, realpath, stat, symlink, writeFile } from "node:fs/promises"
import { isBuiltin } from "node:module"
import { dirname, isAbsolute, join, relative, sep } from "node:path"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { scratchDirectories, sh } from "@makina/core/test/execution.ts"
import { ENTRY_MODULES } from "../scripts/pluginEntries.ts"
import {
  BIOME_CONFIG,
  type BiomeOverride,
  biomeGlob,
  CORE_LOADER_PLUGIN,
  CORE_TSCONFIG,
  coreBoundary,
  corePackage,
  coreRestIncludes,
  DEPENDENCY_GLOB,
  directoryGlob,
  forbiddenImports,
  groupIncludes,
  hostGroups,
  overrideFor,
  pathsKeyMatches,
  ROOT,
  readJson,
  restrictedGroups,
  sourceModules,
  workspacePackages,
} from "./hostBoundary.ts"

/** Fewer core modules than this would mean the boundary checks almost nothing. */
const MINIMUM_CORE_MODULES = 50
/** Core modules end in this: plain TypeScript, so the core type-check covers each and none compiles JSX. */
const CORE_MODULE_EXTENSION = ".ts"
const DEPENDENCY_DIRECTORY = "node_modules"
/** Any parent segment leaves core's flat source directory; absolute specifiers name any file. */
const OUTSIDE_SOURCE_GLOBS = ["..", "**/..", "**/../**", "/**"]
/** `.` and `./` load a directory index, never a named core module beside the importer. */
const DIRECTORY_INDEX_GLOBS = [".", "./"]
/** The stub every host and workspace package resolves to in the core type-check, so a probe's copy needs it. */
const HOST_PACKAGE_STUB = "test/coreHostPackages.d.ts"
/** The configuration `tsconfig.core.json` extends. */
const ROOT_TSCONFIG = "tsconfig.json"
/** The `exports` subpaths of the OpenCode entries, in `ENTRY_MODULES` order. */
const ENTRY_EXPORTS = [".", "./tui"]
/** The `exports` subpath of the server entry, which only the OpenCode package declares. */
const ENTRY_EXPORT = "."
/** Type declaration files, the only installed files core may resolve. */
const DECLARATION_FILE = /\.d\.[cm]?ts$/u
/** The `--traceResolution` lines opening and closing one resolution, `--listFiles` paths and errors. */
const TRACE_KEPT_LINES = "^(========|/)|error TS"
/** The containing file is the `container` capture. */
const TRACE_OPENED =
  /^======== Resolving (?:module|type reference directive) '(?<module>.+?)'(?: from|, containing file) '(?<container>.+?)'/u
/** The resolved file, when one was found, is the `resolved` capture. */
const TRACE_CLOSED =
  /^======== (?:Module name|Type reference directive) '(?<module>.+?)' was (?:successfully resolved to '(?<resolved>.+?)'|not resolved)/u
/** Silences every diagnostic in a module, which the resolution check must see through. */
const NO_CHECK = "// @ts-nocheck"

const scratchDirectory = scratchDirectories("core-type-check-")
/** Bound on the core type-check, well above its few seconds. */
const TYPE_CHECK_TIMEOUT_MS = 60_000
/** A trailing `/*` subpath wildcard, leaving the package root. */
const PATHS_SUBPATH = /\/\*$/u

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
  /** Loaded core source modules, relative to core's source directory, ordered. */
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
  const source = join(await realpath(root), boundary.source)
  const dependencies = (await realpath(join(root, DEPENDENCY_DIRECTORY))) + sep
  // Keep only the trace's block delimiters, listed files and errors, so the output stays far below the pipe cap.
  const { code, output } = await sh(
    root,
    `set -o pipefail; bunx --no-install tsc --noEmit --listFiles --traceResolution -p ${CORE_TSCONFIG} | grep -E '${TRACE_KEPT_LINES}'`,
  )
  const lines = output.split("\n")
  const isCoreModule = (path: string) =>
    path.startsWith(source + sep) && path.endsWith(CORE_MODULE_EXTENSION)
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
      .map((path) => relative(source, path))
      .sort(compareCodeUnits),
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
    const opener = TRACE_OPENED.exec(line)?.groups?.container
    const closed = TRACE_CLOSED.exec(line)?.groups
    const name = closed?.module
    const resolved = closed?.resolved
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
  "every core module type-checks and resolves only core modules, builtins and non-host installed declarations, with every host and workspace package unavailable",
  async () => {
    const { code, errors, checked, strays, escapes } = await coreTypeCheck(ROOT)
    expect({ code, errors, strays, escapes }).toEqual({
      code: 0,
      errors: [],
      strays: [],
      escapes: [],
    })
    expect(checked).toEqual(await sourceModules())
    expect(checked).toContain("sessions.ts")
    expect(checked).toContain("plugin.ts")
  },
  TYPE_CHECK_TIMEOUT_MS,
)

test(
  "a core module reaching a host package, a workspace package, its own package name or another package's files escapes the core type-check even under @ts-nocheck",
  async () => {
    const root = await scratchDirectory()
    const boundary = await coreBoundary()
    const { source } = boundary
    const packages = await workspacePackages()
    const [host] = hostGroups(boundary, packages).flatMap((group) => group.packages)
    const hostModule = join(host?.directory ?? "", "hostProbe.ts")
    const toHost = relative(source, hostModule)
    await Promise.all(
      [CORE_TSCONFIG, ROOT_TSCONFIG, HOST_PACKAGE_STUB].map(async (path) => {
        await mkdir(dirname(join(root, path)), { recursive: true })
        await copyFile(join(ROOT, path), join(root, path))
      }),
    )
    await symlink(join(ROOT, DEPENDENCY_DIRECTORY), join(root, DEPENDENCY_DIRECTORY))
    const probes: [string, string][] = [
      [
        join(source, "clean.ts"),
        'import { join } from "node:path"\nexport const joined = join("a", "b")',
      ],
      [join(source, "typed.ts"), `${NO_CHECK}\nexport type Host = typeof import("@opentui/core")`],
      [join(source, "sideEffect.ts"), `${NO_CHECK}\nimport "@opencode/plugin"`],
      [
        join(source, "attributed.ts"),
        `${NO_CHECK}\nimport { Plugin } from "./helper.dat" with { type: "ts" }\nexport { Plugin }`,
      ],
      [join(source, "relative.ts"), `${NO_CHECK}\nexport * from "${toHost}"`],
      [hostModule, "export const host = 1"],
      ...packages.map((workspace, index): [string, string] => [
        join(source, `named${index}.ts`),
        `${NO_CHECK}\nexport type Named = typeof import("${workspace.name}/clean.ts")`,
      ]),
    ]
    await Promise.all(
      probes.map(async ([module, text]) => {
        await mkdir(dirname(join(root, module)), { recursive: true })
        await writeFile(join(root, module), text)
      }),
    )
    const { code, escapes } = await coreTypeCheck(root)
    expect({ code, escapes }).toEqual({
      code: 0,
      escapes: [
        "attributed.ts: ./helper.dat",
        ...packages.map((workspace, index) => `named${index}.ts: ${workspace.name}/clean.ts`),
        `relative.ts: ${toHost}`,
        "sideEffect.ts: @opencode/plugin",
        "typed.ts: @opentui/core",
      ],
    })
  },
  TYPE_CHECK_TIMEOUT_MS,
)

test("core holds only plain TypeScript modules, excludes none of them, keeps the OpenCode entries outside it, and is non-vacuous", async () => {
  const boundary = await coreBoundary()
  const packages = await workspacePackages()
  const modules = await sourceModules()
  expect(boundary.excluded).toEqual([])
  expect(modules).toContain("sessions.ts")
  expect(modules).toContain("plugin.ts")
  expect(modules.length).toBeGreaterThan(MINIMUM_CORE_MODULES)
  expect(modules.filter((module) => !module.endsWith(CORE_MODULE_EXTENSION))).toEqual([])
  const entryHosts = packages.filter((workspace) => ENTRY_EXPORT in workspace.exports)
  expect(entryHosts).toHaveLength(1)
  const [entryHost] = entryHosts
  expect(ENTRY_EXPORTS.map((subpath) => entryHost?.exports[subpath])).toEqual(
    ENTRY_MODULES.map((entry) => `./${entry}`),
  )
  const entries = ENTRY_MODULES.map((entry) => join(entryHost?.directory ?? "", entry))
  const files = await Promise.all(entries.map((path) => stat(join(ROOT, path))))
  expect(files.every((file) => file.isFile())).toBe(true)
  expect(entries.filter((path) => !relative(boundary.source, path).startsWith(".."))).toEqual([])
})

test("tsconfig.core.json maps every workspace package and every package a host declares beyond core's own to the stub", async () => {
  const boundary = await coreBoundary()
  const packages = await workspacePackages()
  const core = corePackage(boundary, packages)
  const { compilerOptions } = await readJson<{
    compilerOptions: { paths: Record<string, string[]> }
  }>(CORE_TSCONFIG)
  const unmapped = (name: string) =>
    !boundary.hostPackages.some((pathsKey) => pathsKeyMatches(pathsKey, name))
  expect(packages.filter((workspace) => unmapped(workspace.name))).toEqual([])
  expect(
    packages
      .filter((workspace) => workspace !== core)
      .flatMap((workspace) => workspace.declared)
      .filter((name) => !core?.declared.includes(name) && unmapped(name)),
  ).toEqual([])
  expect(new Set(Object.values(compilerOptions.paths).flat())).toEqual(
    new Set([`./${HOST_PACKAGE_STUB}`]),
  )
})

test("Biome restricts core, the rest of its package and each host to exactly the split tsconfig.core.json and the manifests declare", async () => {
  const boundary = await coreBoundary()
  const packages = await workspacePackages()
  const core = corePackage(boundary, packages)
  const { overrides } = await readJson<{ overrides: BiomeOverride[] }>(BIOME_CONFIG)
  const coreOverride = overrides.find((override) =>
    override.plugins?.includes(`./${CORE_LOADER_PLUGIN}`),
  )
  expect(coreOverride?.includes).toEqual([`${boundary.source}/**`])
  expect(restrictedGroups(coreOverride)).toEqual([
    ...boundary.hostPackages.map(biomeGlob),
    DEPENDENCY_GLOB,
    ...packages.filter((workspace) => workspace !== core).map(directoryGlob),
    ...OUTSIDE_SOURCE_GLOBS,
    ...DIRECTORY_INDEX_GLOBS,
  ])
  const coreRest = await overrideFor(coreRestIncludes(boundary))
  expect(restrictedGroups(coreRest)).toEqual(
    forbiddenImports(
      boundary,
      packages,
      packages.filter((workspace) => workspace === core),
    ),
  )
  const groups = hostGroups(boundary, packages)
  expect(groups.flatMap((group) => group.packages).length).toBe(packages.length - 1)
  // Only the host owning the OpenCode entries may import the host packages they load.
  const hostOwners = groups.filter(
    (group) => !forbiddenImports(boundary, packages, group.packages).includes(DEPENDENCY_GLOB),
  )
  expect(hostOwners).toHaveLength(1)
  expect(hostOwners[0]?.packages.some((workspace) => ENTRY_EXPORT in workspace.exports)).toBe(true)
  const owns = await Promise.all(groups.map((group) => overrideFor(groupIncludes(group))))
  expect(owns.map(restrictedGroups)).toEqual(
    groups.map((group) => forbiddenImports(boundary, packages, group.packages)),
  )
  const restricting = overrides.filter((override) => restrictedGroups(override).length > 0)
  expect(restricting).toHaveLength(groups.length + 2)
})
