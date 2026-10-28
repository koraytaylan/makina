import { expect, test } from "bun:test"
import { copyFile, mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { compareCodeUnits } from "../src/compare.ts"
import { scratchDirectories, sh } from "./execution.ts"
import {
  BIOME_CONFIG,
  CORE_LOADER_PLUGIN,
  coreBoundary,
  entryHostAdapters,
  ROOT,
  SOURCE_DIRECTORY,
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
/** A core module reaching a host package by a relative path into the installed packages. */
const DEPENDENCY_PATH_LOAD = 'import "../node_modules/@opentui/solid/scripts/preload.js"'
/** Each way a core module reaches code outside core by a static specifier, one per line. */
const OUTSIDE_CORE_LOADS = [
  'import "../scripts/hostLoad.mjs"',
  'import "./../lint/hostLoad.mjs"',
  'import "./noop.ts/../../scripts/hostLoad.ts"',
  'import "/checkout/scripts/hostLoad.mjs"',
  'import "opencode-makina"',
  'export * from "opencode-makina/tui"',
  'import "."',
  'import "./"',
  'import "./index"',
  'export const entry = import("././tui.ts")',
]
/** The scratch module each lint probe writes into core and into every adapter directory. */
const PROBE_MODULE = "hostProbe.ts"

const scratchDirectory = scratchDirectories("host-boundary-")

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

test("a core import leaving src, naming the package itself or an entrypoint fails lint, while adapters are unrestricted there", async () => {
  const { code, diagnostics, probes } = await lintProbe(
    "style/noRestrictedImports",
    OUTSIDE_CORE_LOADS,
  )
  expect({ code, diagnostics }).toEqual({
    code: 1,
    diagnostics: OUTSIDE_CORE_LOADS.map((_, index) => ({ path: probes[0], line: index + 1 })),
  })
})
