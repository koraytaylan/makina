import { expect, test } from "bun:test"
import { CLAUDE_COMMAND_CATALOG, commandLabel } from "../src/claude/commandCatalog.ts"
import { NO_PLANS_TEXT } from "../src/claude/dashboardSummary.ts"
import { statusLineText } from "../src/claude/statusLine.ts"
import { CONFIRM_FLAG, STOP_COMMAND_NAME, SUMMARY_COMMAND_NAME } from "../src/commandText.ts"
import {
  captureMod,
  commandRunHandler,
  engineBridge,
  engineFor,
  modContext,
  passThrough,
  repository,
  type SessionStartHandler,
} from "./claudeBridgeHarness.ts"
import { type SessionEndHandler, snapshot } from "./claudePhase4StatusFixtures.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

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

test("a status refresh still in flight when the session ends never pins its line after the end", async () => {
  const root = await repository(scratch)
  let release: (line: string | undefined) => void = () => undefined
  const pending = new Promise<string | undefined>((resolve) => {
    release = resolve
  })
  const { ctx, statuses } = modContext(
    root,
    engineFor({ ...engineBridge(root), readStatus: () => pending }),
  )
  const hooks = captureMod()
  const start = hooks.get("session.start") as SessionStartHandler
  const end = hooks.get("session.end") as SessionEndHandler
  await within(start(ctx, { cwd: root, isInteractive: false }, passThrough), "session start")
  await within(end(ctx, { reason: "exit" }, passThrough), "session end")
  release(statusLineText(snapshot("running")))
  await within(new Promise<void>((resolve) => setTimeout(resolve, 0)), "in-flight refresh settles")
  expect(statuses.at(-1)).toBeUndefined()
})

test("a status timer started after the session ended is cancelled at once", async () => {
  const root = await repository(scratch)
  const hooks = captureMod()
  const { ctx } = modContext(root, engineFor(engineBridge(root)))
  let created = 0
  let cancelled = 0
  let releaseRoles: (value: string | undefined) => void = () => undefined
  const roleRules = new Promise<string | undefined>((resolve) => {
    releaseRoles = resolve
  })
  // Only the first read, the start's, waits; the session end's read answers at once.
  let reads = 0
  const gated = {
    ...ctx,
    env: {
      get: () => {
        reads += 1
        if (reads === 1) {
          return roleRules
        }
        return Promise.resolve(undefined)
      },
    },
    clock: {
      ...ctx.clock,
      every: () => {
        created += 1
        return {
          cancel: () => {
            cancelled += 1
          },
        }
      },
    },
  }
  const start = hooks.get("session.start") as SessionStartHandler
  const end = hooks.get("session.end") as SessionEndHandler
  const started = start(gated, { cwd: root, isInteractive: false }, passThrough)
  await within(end(gated, { reason: "exit" }, passThrough), "session end")
  releaseRoles(undefined)
  await within(started, "session start")
  expect({ created, cancelled }).toEqual({ created: 1, cancelled: 1 })
})
