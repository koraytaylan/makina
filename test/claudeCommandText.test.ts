import { expect, test } from "bun:test"
import { CLAUDE_COMMAND_CATALOG, CONFIRM_FLAG } from "../src/claude/commandCatalog.ts"
import { createClaudeHost } from "../src/claude/host.ts"
import {
  CONFIG_COMMAND_NAME,
  INIT_COMMAND_TEXT,
  MODEL_RESET_COMMAND_NAME,
  STOP_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
} from "../src/commandText.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { startMakina } from "../src/plugin.ts"
import { engineConfig } from "./claudeLifecycleFixtures.ts"
import { SESSION_ID } from "./claudeMcpHarness.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("claude-command-text-")

test("the shared kill-switch and settings command names keep the spelling both hosts register", () => {
  expect(STOP_COMMAND_NAME).toBe("makina-stop")
  expect(CONFIG_COMMAND_NAME).toBe("makina-config")
  expect(MODEL_RESET_COMMAND_NAME).toBe("makina-model-reset")
  expect(STOP_PLAN_COMMAND_TEXT.description).toContain("use /makina-stop to stop every run")
})

test("the shared stop-plan description names how /makina-stop confirms on each host, never an interactive kill switch", () => {
  const { description } = STOP_PLAN_COMMAND_TEXT
  expect(description).toContain("confirmed in a dialog on OpenCode")
  expect(description).toContain(`with ${CONFIRM_FLAG} on Claude Code`)
  expect(description).not.toContain("interactive")
})

test("each command name and description is defined once across the core and the mod catalog, and the mod catalog matches the core text", async () => {
  const root = await scratch()
  const parts = createClaudeHost(engineConfig(root, SESSION_ID))
  const unload = await withStateHome("claude-command-text-state-", () =>
    startMakina(parts.host, { log: () => undefined }),
  )
  try {
    const core = new Map<string, string>()
    for (const entry of parts.commands.list()) {
      expect(core.has(entry.name)).toBe(false)
      core.set(entry.name, entry.description)
    }
    const mod = new Map<string, string>()
    for (const spec of CLAUDE_COMMAND_CATALOG) {
      expect(mod.has(spec.name)).toBe(false)
      mod.set(spec.name, spec.description)
    }

    const descriptionsByName = new Map<string, Set<string>>()
    for (const [name, description] of [...core, ...mod]) {
      const descriptions = descriptionsByName.get(name) ?? new Set<string>()
      descriptions.add(description)
      descriptionsByName.set(name, descriptions)
    }
    for (const [name, descriptions] of descriptionsByName) {
      expect([name, descriptions.size]).toEqual([name, 1])
    }

    const shared = [...core.keys()].filter((name) => mod.has(name)).sort(compareCodeUnits)
    expect(shared).toEqual(
      [INIT_COMMAND_TEXT.name, STOP_PLAN_COMMAND_TEXT.name].sort(compareCodeUnits),
    )
    expect(core.get(INIT_COMMAND_TEXT.name)).toBe(INIT_COMMAND_TEXT.description)
    expect(core.get(STOP_PLAN_COMMAND_TEXT.name)).toBe(STOP_PLAN_COMMAND_TEXT.description)
    for (const name of shared) {
      expect([name, mod.get(name)]).toEqual([name, core.get(name)])
    }
  } finally {
    await unload()
  }
})
