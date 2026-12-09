import { expect, test } from "bun:test"
import { APPROVE_COMMAND_TEXT } from "@makina/core/approvalWording.ts"
import {
  CONFIG_COMMAND_NAME,
  CONFIRM_FLAG,
  IMPLEMENT_COMMAND_NAME,
  INIT_COMMAND_TEXT,
  MODEL_COMMAND_NAME,
  MODEL_RESET_COMMAND_NAME,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  STOP_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
  STOP_PLAN_DESCRIPTION,
  SUMMARY_COMMAND_NAME,
  WATCH_COMMAND_TEXT,
} from "@makina/core/commandText.ts"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { startMakina } from "@makina/core/plugin.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import {
  CLAUDE_COMMAND_CATALOG,
  CLAUDE_STOP_PLAN_DESCRIPTION,
  RETRY_TASK_COMMAND_NAME,
} from "../src/commandCatalog.ts"
import { createClaudeHost } from "../src/host.ts"
import { engineConfig } from "./claudeLifecycleFixtures.ts"
import { SESSION_ID } from "./claudeMcpHarness.ts"

const scratch = scratchDirectories("claude-command-text-")

test("the catalog names exactly the mod commands, and only /makina and the direct workflow commands open the pane", () => {
  expect(CLAUDE_COMMAND_CATALOG.map((spec) => spec.name)).toEqual([
    INIT_COMMAND_TEXT.name,
    STOP_COMMAND_NAME,
    STOP_PLAN_COMMAND_TEXT.name,
    CONFIG_COMMAND_NAME,
    MODEL_COMMAND_NAME,
    MODEL_RESET_COMMAND_NAME,
    APPROVE_COMMAND_TEXT.name,
    SUMMARY_COMMAND_NAME,
    PLAN_COMMAND_NAME,
    IMPLEMENT_COMMAND_NAME,
    REPAIR_COMMAND_NAME,
    RETRY_TASK_COMMAND_NAME,
    WATCH_COMMAND_TEXT.name,
  ])
  const opensPane = CLAUDE_COMMAND_CATALOG.filter((spec) => "opensPane" in spec && spec.opensPane)
  expect(opensPane.map((spec) => spec.name)).toEqual([
    SUMMARY_COMMAND_NAME,
    PLAN_COMMAND_NAME,
    IMPLEMENT_COMMAND_NAME,
    REPAIR_COMMAND_NAME,
  ])
  expect(CONFIRM_FLAG).toBe("--yes")
})

test("the shared kill-switch and settings command names keep the spelling both hosts register", () => {
  expect(STOP_COMMAND_NAME).toBe("makina-stop")
  expect(CONFIG_COMMAND_NAME).toBe("makina-config")
  expect(MODEL_RESET_COMMAND_NAME).toBe("makina-model-reset")
})

test(`the stop-plan description says it needs no confirmation and names the /${STOP_COMMAND_NAME} dialog or ${CONFIRM_FLAG} of the second host`, () => {
  expect(CLAUDE_STOP_PLAN_DESCRIPTION).toBe(
    `Request an immediate stop for a specific Makina implementation run: the host interrupts active work and preserves landed work. Pass the plan explicitly; this stop needs no confirmation. /${STOP_COMMAND_NAME} stops every live Makina run, plan approval, auto mode and watch in this checkout, after a dialog in an interactive session or with ${CONFIRM_FLAG} otherwise.`,
  )
  expect(CONFIRM_FLAG).toBe("--yes")
})

test(`the stop-plan description and the /${STOP_COMMAND_NAME} catalog entry state one scope, as rendered`, () => {
  expect(STOP_PLAN_DESCRIPTION).toBe(
    "Request an immediate stop for a specific Makina implementation run: the host interrupts active work and preserves landed work. Pass the plan explicitly; use /makina-stop to stop every live Makina run, plan approval, auto mode and watch in this checkout, confirmed",
  )
  const stop = CLAUDE_COMMAND_CATALOG.find((entry) => entry.name === STOP_COMMAND_NAME)
  expect(stop?.description).toBe(
    "Stop every live Makina run, plan approval, auto mode and watch in this checkout, and abort this session's turn.",
  )
})

test("the init hint says that --setup, a whole setup, needs both --source and --delivery", () => {
  const init = CLAUDE_COMMAND_CATALOG.find((entry) => entry.name === INIT_COMMAND_TEXT.name)
  expect(init?.argumentHint).toBe(
    "[folder] [--source plans|github|gitlab|azure|jira ...] [--delivery local|pull_request ...] [--setup, which needs --source and --delivery]",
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
