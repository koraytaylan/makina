/**
 * Loads a plugin's hooks modules the way Claude Code's mod runtime does: bundled, in a fresh context that holds
 * the language's built-ins and web APIs but no `Bun` global, and then registered there. `claude plugin validate`
 * only analyzes a hooks module, and every makina test runs under Bun, so without this a module that read `Bun`
 * while loading would be deployed and fail in every session with "ReferenceError: Bun is not defined".
 */

import { readFile } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"
import { runInNewContext } from "node:vm"
import { parseJsonTextOrError } from "@makina/core/jsonSpans.ts"
import { noop } from "@makina/core/noop.ts"
import { isPlainRecord } from "@makina/core/record.ts"

/** Where a plugin folder keeps its hooks manifest. */
const HOOKS_MANIFEST = join("hooks", "hooks.json")
/** The name of the generated entry that exposes a hooks module's `register`. */
const PROBE_ENTRY = "hooks-runtime-probe.ts"
/** The global a bundled hooks module leaves its `register` under. */
const REGISTER_GLOBAL = "__hooksRegister"

/** A hooks module built into one script, with the repository files it was built from. */
interface BuiltHooksModule {
  readonly code: string
  readonly files: readonly string[]
}

/** The functions the mod runtime calls a hooks module's `register` with: a hook registrar that records nothing. */
type HooksRegister = (
  on: (event: string, ...rest: unknown[]) => { readonly catch: () => void },
) => void

/** The hooks modules a plugin folder's manifest names, as absolute paths; none when it has no readable manifest. */
async function hooksModulePaths(pluginDir: string): Promise<string[]> {
  const text = await readFile(join(pluginDir, HOOKS_MANIFEST), "utf8").catch(() => "")
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed || !isPlainRecord(parsed.value) || !Array.isArray(parsed.value.modules)) {
    return []
  }
  const hooksDir = join(pluginDir, "hooks")
  return parsed.value.modules
    .filter((module): module is string => typeof module === "string")
    .map((module) => resolve(hooksDir, module))
}

/** Bundles the hooks module at `entryPath` with everything it imports into one script that defines its `register`. */
async function buildHooksModule(entryPath: string): Promise<BuiltHooksModule> {
  const result = await Bun.build({
    entrypoints: [PROBE_ENTRY],
    files: {
      [PROBE_ENTRY]: `import { register } from ${JSON.stringify(entryPath)}\n(globalThis as Record<string, unknown>).${REGISTER_GLOBAL} = register\n`,
    },
    target: "browser",
    format: "iife",
    metafile: true,
  })
  const [output] = result.outputs
  if (!result.success || output === undefined || result.metafile === undefined) {
    throw new Error(`did not build: ${result.logs.join("; ")}`)
  }
  const files = Object.keys(result.metafile.inputs).filter((input) => input !== PROBE_ENTRY)
  return { code: await output.text(), files }
}

/**
 * Runs a built hooks module in a fresh context that has this process's built-ins and web APIs (AbortController,
 * URL, timers) but not `Bun`, then evaluates `expression` there and returns its value. A load error throws.
 */
function runWithoutBun(code: string, expression: string): unknown {
  const context: Record<string, unknown> = {}
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    if (name !== "Bun") {
      context[name] = (globalThis as Record<string, unknown>)[name]
    }
  }
  return runInNewContext(`${code}\n;${expression}`, context)
}

/** The `register` of a built hooks module after it ran without `Bun`; a load error throws. */
function registerOf(code: string): HooksRegister {
  const register = runWithoutBun(code, `globalThis.${REGISTER_GLOBAL}`)
  if (typeof register !== "function") {
    throw new Error("exports no register function")
  }
  return register as HooksRegister
}

/** Loads one hooks module without `Bun` and registers its hooks; the error text when that fails. */
async function loadError(entryPath: string): Promise<string | undefined> {
  try {
    const registered: string[] = []
    const { code } = await buildHooksModule(entryPath)
    registerOf(code)((event) => {
      registered.push(event)
      return { catch: noop }
    })
    if (registered.length === 0) {
      return "registered no hook"
    }
    return undefined
  } catch (error) {
    return String(error)
  }
}

/**
 * The errors of loading every hooks module of `pluginDir` in a runtime without `Bun`, as `path: message`
 * lines relative to the plugin folder; none when each loads and registers a hook.
 */
async function hooksRuntimeErrors(pluginDir: string): Promise<string[]> {
  const modules = await hooksModulePaths(pluginDir)
  const errors = await Promise.all(modules.map((module) => loadError(module)))
  return errors.flatMap((error, index) => {
    if (error === undefined) {
      return []
    }
    const module = relative(pluginDir, modules[index] ?? dirname(pluginDir))
    return [`${module}: does not load in the Claude Code mod runtime, which has no Bun: ${error}`]
  })
}

export type { BuiltHooksModule, HooksRegister }
export { buildHooksModule, hooksModulePaths, hooksRuntimeErrors, registerOf, runWithoutBun }
