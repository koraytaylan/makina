import { expect, test } from "bun:test"
import { copyFile, mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { scratchDirectories, sh } from "@makina/core/test/execution.ts"
import {
  BIOME_CONFIG,
  CORE_LOADER_PLUGIN,
  coreBoundary,
  corePackage,
  DEPENDENCY_GLOB,
  forbiddenImports,
  hostGroups,
  ROOT,
  workspacePackages,
} from "./hostBoundary.ts"

const BIOME = join(ROOT, "node_modules", ".bin", "biome")
/** Loads a core module may make, and near-miss names that are no loader. */
const LITERAL_LOADS = [
  'const specifier = "./noop.ts"',
  'export const literal = import("./noop.ts")',
  'export const required = "requireX"',
  "export class Built { constructor() { this.made = 1 } }",
  "export const plain = { require: 1, constructorName: 2 }",
  'import { noop as renamed } from "./noop.ts"',
  'export { readFile } from "node:fs"',
  'export const builtin = import("node:fs")',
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
  'import { require as loadRequire } from "./noop.ts"',
  'import { createRequire as loadCreated } from "./noop.ts"',
  'import { Function as LoadFunction } from "./noop.ts"',
  'import { constructor as loadConstructor } from "./noop.ts"',
  'import { mainModule as loadMain } from "./noop.ts"',
  'import { Worker as Thread } from "./noop.ts"',
  'import { SharedWorker as SharedThread } from "./noop.ts"',
  'import { SharedWorker } from "./noop.ts"',
  'import * as threads from "node:worker_threads"',
  'export * from "worker_threads"',
  'import "data:text/javascript,"',
  'export { host } from "file:///checkout/src/%6Fpencode/tui.ts"',
  'export const fetched = import("https://example.com/host.ts")',
  'declare module "ambient" { export const typed: 1 }',
  'import { attributed } from "./noop.ts" with { type: "ts" }',
  'export const optioned = import("./noop.ts", { with: { type: "ts" } })',
]
/** A module reaching a host package by a relative path into the installed packages. */
const DEPENDENCY_PATH_LOAD = 'import "../../node_modules/@opentui/solid/scripts/preload.js"'
/** Each way a core module reaches code outside core by a static specifier, one per line; hosts may. */
const OUTSIDE_CORE_LOADS = [
  'import "../scripts/hostLoad.mjs"',
  'import "./../lint/hostLoad.mjs"',
  'import "./noop.ts/../../scripts/hostLoad.ts"',
  'import "/checkout/scripts/hostLoad.mjs"',
  'import "../../core/src/compare.ts"',
  'import "@makina/core"',
  'export * from "@makina/core/compare.ts"',
  'import "."',
  'import "./"',
]
/** Where each lint probe sits: core's source, the rest of core's package, each host package and the command line. */
const CORE_SOURCE = "core source"
const CORE_REST = "core rest"
const OPENCODE = "@makina/opencode"
const CLAUDE = "@makina/claude"
const GUARD = "@makina/claude-guard"
const CLI = "@makina/cli"
/** Code that never reaches the OpenCode adapter or its packages. */
const NOT_OPENCODE = [CORE_SOURCE, CORE_REST, CLAUDE, GUARD, CLI]
/** Code that never reaches the Claude Code adapter or its guard. */
const NOT_CLAUDE = [CORE_SOURCE, CORE_REST, OPENCODE, CLI]
/** Code that never reaches the command line. */
const NOT_CLI = [CORE_SOURCE, CORE_REST, OPENCODE, CLAUDE, GUARD]
/** Each way to reach another host's code or packages, one per line, with the probes that refuse it. */
const CROSS_HOST_LOADS: [string, string[]][] = [
  ['import "@makina/opencode"', NOT_OPENCODE],
  ['export * from "@makina/opencode/tui"', NOT_OPENCODE],
  ['import "@makina/opencode/plugin.ts"', NOT_OPENCODE],
  ['import "../../opencode/src/plugin.ts"', NOT_OPENCODE],
  ['import "@opencode/plugin"', NOT_OPENCODE],
  ['import "@opentui/core"', NOT_OPENCODE],
  ['import "solid-js"', NOT_OPENCODE],
  ['import "solid-js/web"', NOT_OPENCODE],
  ['import "@makina/claude/sessionApi.ts"', NOT_CLAUDE],
  ['import "../../claude/src/sessionApi.ts"', NOT_CLAUDE],
  ['import "@makina/claude-guard/hooks/guardSupport.ts"', NOT_CLAUDE],
  ['import "../../claude-guard/hooks/guardSupport.ts"', NOT_CLAUDE],
  ['import "@makina/cli/main.ts"', NOT_CLI],
  ['import "../../cli/src/main.ts"', NOT_CLI],
]
/** The scratch module each lint probe writes. */
const PROBE_MODULE = "hostProbe.ts"

const scratchDirectory = scratchDirectories("host-boundary-")

interface Probe {
  /** {@link CORE_SOURCE}, {@link CORE_REST} or the host package's name. */
  owner: string
  path: string
}

interface ProbeDiagnostic {
  path: string
  line: number
}

/** The probes: one in core's source, one beside it in core's package, and one in each host package. */
async function lintProbes(): Promise<Probe[]> {
  const boundary = await coreBoundary()
  const packages = await workspacePackages()
  const core = corePackage(boundary, packages)
  return [
    { owner: CORE_SOURCE, path: join(boundary.source, PROBE_MODULE) },
    { owner: CORE_REST, path: join(dirname(boundary.source), PROBE_MODULE) },
    ...packages
      .filter((workspace) => workspace !== core)
      .map((workspace) => ({
        owner: workspace.name,
        path: join(workspace.directory, PROBE_MODULE),
      })),
  ].sort((left, right) => compareCodeUnits(left.path, right.path))
}

/**
 * Lint `lines` as one module at every probe in a scratch copy of the Biome
 * configuration with only `rule` enabled, returning the exit code and each
 * diagnostic's location ordered by path and line.
 */
async function lintProbe(rule: string, lines: string[]) {
  const root = await scratchDirectory()
  const probes = await lintProbes()
  await Promise.all(
    [BIOME_CONFIG, CORE_LOADER_PLUGIN, ...probes.map((probe) => probe.path)].map(async (path) => {
      await mkdir(dirname(join(root, path)), { recursive: true })
      if (path.endsWith(PROBE_MODULE)) {
        await writeFile(join(root, path), lines.join("\n"))
      } else {
        await copyFile(join(ROOT, path), join(root, path))
      }
    }),
  )
  const { code, output } = await sh(
    root,
    `${BIOME} lint --only=${rule} --vcs-enabled=false --reporter=json ${dirname(dirname((await coreBoundary()).source))}`,
  )
  const report = output.split("\n").find((line) => line.startsWith("{"))
  const { diagnostics } = JSON.parse(report ?? "{}") as {
    diagnostics?: { location: { path: string; start: { line: number } } }[]
  }
  const located = (diagnostics ?? [])
    .map(({ location }): ProbeDiagnostic => ({ path: location.path, line: location.start.line }))
    .sort((left, right) => compareCodeUnits(left.path, right.path) || left.line - right.line)
  return { code, diagnostics: located, probes }
}

/** The diagnostics expected when each probe refuses exactly the lines `refuses` names for it, in order. */
function expectedDiagnostics(probes: Probe[], refuses: (probe: Probe) => number[]) {
  return probes.flatMap((probe) => refuses(probe).map((line) => ({ path: probe.path, line })))
}

function linesOf(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index + 1)
}

test("each runtime loader in a core module fails lint once, while the rest of core and every host may use them", async () => {
  const { code, diagnostics, probes } = await lintProbe("plugin", [
    ...LITERAL_LOADS,
    ...RUNTIME_LOADS,
  ])
  expect({ code, diagnostics }).toEqual({
    code: 1,
    diagnostics: expectedDiagnostics(probes, (probe) => {
      if (probe.owner !== CORE_SOURCE) {
        return []
      }
      return RUNTIME_LOADS.map((_, index) => LITERAL_LOADS.length + index + 1)
    }),
  })
})

test("a relative import into the installed packages fails lint in all of core and in every host but the entries' host", async () => {
  const { code, diagnostics, probes } = await lintProbe("style/noRestrictedImports", [
    DEPENDENCY_PATH_LOAD,
  ])
  const boundary = await coreBoundary()
  const packages = await workspacePackages()
  const allowed = hostGroups(boundary, packages)
    .filter(
      (group) => !forbiddenImports(boundary, packages, group.packages).includes(DEPENDENCY_GLOB),
    )
    .flatMap((group) => group.packages.map((workspace) => workspace.name))
  expect(allowed).toEqual([OPENCODE])
  expect({ code, diagnostics }).toEqual({
    code: 1,
    diagnostics: expectedDiagnostics(probes, (probe) => {
      if (allowed.includes(probe.owner)) {
        return []
      }
      return [1]
    }),
  })
})

test("a core import leaving its source directory, naming its own package or a directory index fails lint, while the rest of core and every host may", async () => {
  const { code, diagnostics, probes } = await lintProbe(
    "style/noRestrictedImports",
    OUTSIDE_CORE_LOADS,
  )
  expect({ code, diagnostics }).toEqual({
    code: 1,
    diagnostics: expectedDiagnostics(probes, (probe) => {
      if (probe.owner !== CORE_SOURCE) {
        return []
      }
      return linesOf(OUTSIDE_CORE_LOADS.length)
    }),
  })
})

test("core and each host fail lint on every import of another host's package, files or installed packages, by name or relative path", async () => {
  const { code, diagnostics, probes } = await lintProbe(
    "style/noRestrictedImports",
    CROSS_HOST_LOADS.map(([line]) => line),
  )
  expect(probes.map((probe) => probe.owner).sort(compareCodeUnits)).toEqual(
    [CORE_SOURCE, CORE_REST, OPENCODE, CLAUDE, GUARD, CLI].sort(compareCodeUnits),
  )
  expect({ code, diagnostics }).toEqual({
    code: 1,
    diagnostics: expectedDiagnostics(probes, (probe) =>
      linesOf(CROSS_HOST_LOADS.length).filter((line) =>
        CROSS_HOST_LOADS[line - 1]?.[1].includes(probe.owner),
      ),
    ),
  })
})
