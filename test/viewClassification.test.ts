/**
 * No way of starting work lands without saying what the Now view shows of it: the commands and tools
 * come from the hosts' own catalogs, the background sites from the sources.
 */
import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { makinaCommands } from "@makina/core/pluginCommands.ts"
import { makinaTools } from "@makina/core/pluginTools.ts"
import { verifyToolDefinition } from "@makina/core/verifyTool.ts"
import { Glob } from "bun"
import { BRIDGE_HELLO_TOOL } from "../packages/claude/src/bridgeProtocol.ts"
import {
  CLAUDE_COMMAND_CATALOG,
  MOD_REQUEST_COMMAND_NAME,
} from "../packages/claude/src/commandCatalog.ts"
import plugin from "../packages/opencode/tui.ts"
import {
  BACKGROUND_VIEWS,
  COMMAND_VIEWS,
  type Proof,
  TOOL_VIEWS,
  type ViewStanding,
} from "./viewClassification.ts"

const ROOT = join(import.meta.dir, "..")
const HOLD_SITE = /\blifetime\s*\.\s*hold\(/gu
const PROOF_SEPARATOR = " :: "

/** A stand-in that answers every property and call with itself, so a registration can run anywhere. */
function anything(): unknown {
  const target = (): void => undefined
  const proxy: unknown = new Proxy(target, {
    get: (_target, key) => {
      if (key === "then") {
        return
      }
      if (key === Symbol.iterator) {
        return function* none() {
          // Nothing to list.
        }
      }
      return proxy
    },
    apply: () => proxy,
  })
  return proxy
}

/** The slash names the OpenCode TUI plugin registers. */
async function tuiSlashNames(): Promise<string[]> {
  const names: string[] = []
  const rest = anything()
  const keymap = {
    layer: (factory: () => { commands: { slash?: { name: string } }[] }) => {
      for (const command of factory().commands) {
        if (command.slash !== undefined) {
          names.push(command.slash.name)
        }
      }
    },
  }
  const context = new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === "keymap") {
          return keymap
        }
        return rest
      },
    },
  ) as Parameters<typeof plugin.setup>[0]
  const cleanup = await plugin.setup(context)
  await cleanup?.()
  return names
}

function sorted(names: Iterable<string>): string[] {
  return [...names].toSorted((left, right) => left.localeCompare(right))
}

/** The names the hosts register, without repeats. */
async function commandNames(): Promise<string[]> {
  const workflows = {} as Parameters<typeof makinaCommands>[0]
  const host = { toolCalling: "code-mode" } as Parameters<typeof makinaCommands>[1]
  const names = [
    ...makinaCommands(workflows, host).map((command) => command.name),
    ...CLAUDE_COMMAND_CATALOG.map((command) => command.name),
    MOD_REQUEST_COMMAND_NAME,
    ...(await tuiSlashNames()),
  ]
  return sorted(new Set(names))
}

function toolNames(): string[] {
  const workflows = {} as Parameters<typeof makinaTools>[0]
  const direct = {} as Parameters<typeof makinaTools>[2]
  const names = [
    ...makinaTools(workflows, "code-mode", direct).map((tool) => tool.name),
    ...makinaTools(workflows, "direct", direct).map((tool) => tool.name),
    verifyToolDefinition().name,
    BRIDGE_HELLO_TOOL,
  ]
  return sorted(new Set(names))
}

/** How many background holds each source file has. */
async function holdSites(): Promise<Record<string, number>> {
  const sites: Record<string, number> = {}
  const sources = new Glob("packages/*/src/**/*.{ts,tsx}").scan({ cwd: ROOT })
  for await (const file of sources) {
    const found = (await readFile(join(ROOT, file), "utf8")).match(HOLD_SITE)
    if (found !== null) {
      sites[file] = found.length
    }
  }
  return sites
}

function proofsOf(views: ViewStanding): readonly Proof[] {
  if ("shows" in views) {
    return views.shows
  }
  return []
}

test("every command of both hosts is classified, and no entry names a command that is gone", async () => {
  expect(sorted(COMMAND_VIEWS.keys())).toEqual(await commandNames())
})

test("every tool a model can call is classified, and no entry names a tool that is gone", () => {
  expect(sorted(TOOL_VIEWS.keys())).toEqual(toolNames())
})

test("every background hold is classified", async () => {
  const classified = Object.fromEntries(
    [...BACKGROUND_VIEWS].map(([file, entry]) => [file, entry.sites]),
  )
  expect(await holdSites()).toEqual(classified)
})

test("every test an entry names exists under that title", async () => {
  const proofs = new Set([
    ...[...COMMAND_VIEWS.values()].flatMap(proofsOf),
    ...[...TOOL_VIEWS.values()].flatMap(proofsOf),
    ...[...BACKGROUND_VIEWS.values()].flatMap((entry) => proofsOf(entry.views)),
  ])
  const missing = await Promise.all(
    [...proofs].map(async (proof) => {
      const [file, title] = proof.split(PROOF_SEPARATOR)
      const source = await readFile(join(ROOT, file ?? ""), "utf8").catch(() => "")
      if (source.includes(`"${title}"`)) {
        return []
      }
      return [proof]
    }),
  )
  expect(missing.flat()).toEqual([])
})
