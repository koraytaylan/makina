import { expect, test } from "bun:test"
import { CONFIRM_FLAG, STOP_COMMAND_NAME, SUMMARY_COMMAND_NAME } from "@makina/core/commandText.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { CLAUDE_COMMAND_CATALOG, commandLabel } from "../src/commandCatalog.ts"
import { NO_PLANS_TEXT } from "../src/dashboardSummary.ts"
import {
  captureMod,
  commandRunHandler,
  engineBridge,
  engineFor,
  modContext,
  repository,
} from "./claudeBridgeHarness.ts"

const scratch = scratchDirectories("claude-phase4-status-")

test("a command result is toasted with the text the person reads", async () => {
  const root = await repository(scratch)
  const hooks = captureMod()
  const { ctx, toasts } = modContext(root, engineFor(engineBridge(root)))
  const result = await commandRunHandler(hooks, SUMMARY_COMMAND_NAME)(ctx, { args: "" })
  expect(result).toEqual({ text: NO_PLANS_TEXT })
  expect(toasts).toEqual([NO_PLANS_TEXT])
})

test("a refused command is toasted with its refusal text", async () => {
  const root = await repository(scratch)
  const hooks = captureMod()
  const { ctx, toasts } = modContext(root, engineFor(engineBridge(root)))
  const refused = await commandRunHandler(hooks, STOP_COMMAND_NAME)(ctx, {
    args: `--now ${CONFIRM_FLAG}`,
  })
  expect(refused.text).toContain("unexpected argument")
  expect(toasts).toEqual([refused.text])
})

test("every makina command in a factory role process is refused without reaching the engine", async () => {
  const root = await repository(scratch)
  const hooks = captureMod()
  const { ctx, calls, aborts } = modContext(root, engineFor(engineBridge(root)))
  const roleCtx = {
    ...ctx,
    env: {
      get: (name: string) => {
        if (name === "MAKINA_ROLE_RULES") {
          return Promise.resolve("sealed")
        }
        return Promise.resolve(undefined)
      },
    },
  }
  const refusals = await Promise.all(
    CLAUDE_COMMAND_CATALOG.map(async (spec) => ({
      spec,
      refused: await commandRunHandler(hooks, spec.name)(roleCtx, { args: CONFIRM_FLAG }),
    })),
  )
  expect(refusals).toHaveLength(CLAUDE_COMMAND_CATALOG.length)
  for (const { spec, refused } of refusals) {
    expect(refused.text).toBe(
      `${commandLabel(spec.name)} runs only in the main chat, not in a factory role`,
    )
  }
  expect(calls).toEqual([])
  expect(aborts).toEqual([])
})
