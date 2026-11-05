import { expect, test } from "bun:test"
import { APPROVE_COMMAND_TEXT } from "../src/approvalWording.ts"
import {
  CLAUDE_COMMAND_CATALOG,
  CLAUDE_STOP_PLAN_DESCRIPTION,
} from "../src/claude/commandCatalog.ts"
import { createClaudeHost } from "../src/claude/host.ts"
import {
  CONFIG_COMMAND_NAME,
  CONFIRM_FLAG,
  INIT_COMMAND_TEXT,
  MODEL_RESET_COMMAND_NAME,
  STOP_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
  STOP_PLAN_DESCRIPTION,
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
})

test(`the stop-plan description says it needs no confirmation and names the /${STOP_COMMAND_NAME} dialog or ${CONFIRM_FLAG} of the second host`, () => {
  expect(CLAUDE_STOP_PLAN_DESCRIPTION).toBe(
    `Request an immediate stop for a specific Makina implementation run: the host interrupts active work and preserves landed work. Pass the plan explicitly; this stop needs no confirmation. /${STOP_COMMAND_NAME} stops every run in the checkout, after a dialog in an interactive session or with ${CONFIRM_FLAG} otherwise.`,
  )
  expect(CONFIRM_FLAG).toBe("--yes")
})

test(`the stop-plan description and the /${STOP_COMMAND_NAME} catalog entry state one scope, as rendered`, () => {
  expect(STOP_PLAN_DESCRIPTION).toBe(
    "Request an immediate stop for a specific Makina implementation run: the host interrupts active work and preserves landed work. Pass the plan explicitly; use /makina-stop to stop every live Makina run and plan approval in this checkout, confirmed",
  )
  const stop = CLAUDE_COMMAND_CATALOG.find((entry) => entry.name === STOP_COMMAND_NAME)
  expect(stop?.description).toBe(
    "Stop every live Makina run and plan approval in this checkout, and abort this session's turn.",
  )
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
      [APPROVE_COMMAND_TEXT.name, INIT_COMMAND_TEXT.name, STOP_PLAN_COMMAND_TEXT.name].sort(
        compareCodeUnits,
      ),
    )
    expect(core.get(INIT_COMMAND_TEXT.name)).toBe(INIT_COMMAND_TEXT.description)
    expect(core.get(STOP_PLAN_COMMAND_TEXT.name)).toBe(CLAUDE_STOP_PLAN_DESCRIPTION)
    for (const name of shared) {
      expect([name, mod.get(name)]).toEqual([name, core.get(name)])
    }
  } finally {
    await unload()
  }
})
