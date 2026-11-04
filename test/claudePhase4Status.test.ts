import { expect, test } from "bun:test"
import {
  BRIDGE_POLL_TOOL,
  BRIDGE_STATUS_TOOL,
  MAX_STATUS_LINE_CHARACTERS,
} from "../src/claude/bridgeProtocol.ts"
import { CLAUDE_COMMAND_CATALOG, commandLabel } from "../src/claude/commandCatalog.ts"
import { NO_PLANS_TEXT } from "../src/claude/dashboardSummary.ts"
import type { ModHookContext } from "../src/claude/modTypes.js"
import { IDLE_STATUS_LINE, readStatusLine, statusLineText } from "../src/claude/statusLine.ts"
import {
  CONFIRM_FLAG,
  PRODUCT_NAME,
  STOP_COMMAND_NAME,
  SUMMARY_COMMAND_NAME,
} from "../src/commandText.ts"
import type { RunState } from "../src/dashboardTypes.ts"
import type { FactoryProgressSnapshot } from "../src/factoryProgress.ts"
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
import { toolResult } from "./claudeMcpHarness.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { pollUntil, within } from "./timing.ts"

const scratch = scratchDirectories("claude-phase4-status-")

/** The progress bar of 2 of 5 units done, as the footer and the status line draw it. */
const BAR = "████░░░░░░ 2/5"
/** A cause longer than the status line can carry, so the bound must cut it. */
const LONG_CAUSE_CHARACTERS = 1000
/** Attempts and spacing of the bounded wait for the mod's background refresh. */
const STATUS_WAIT = { attempts: 400, intervalMs: 5 }

/** The session-end handler the mod registered, typed as the loader calls it. */
type SessionEndHandler = (
  ctx: ModHookContext,
  event: { readonly reason: string },
  next: (event: { readonly reason: string }) => Promise<unknown>,
) => Promise<unknown>

/** Every run state, so a per-phase claim is checked against all of them; typed to fail on a missing state. */
const EVERY_RUN_STATE: readonly RunState[] = Object.keys({
  running: true,
  integrating: true,
  stopping: true,
  stopped: true,
  failed: true,
  repairing: true,
  landed: true,
  interrupted: true,
  unverified: true,
} satisfies Record<RunState, true>) as RunState[]

/** A run snapshot in the given phase with 2 of 5 units done. */
function snapshot(
  phase: RunState,
  extra: Partial<FactoryProgressSnapshot> = {},
): FactoryProgressSnapshot {
  return { slug: "phase4-status-run", phase, completed: 2, total: 5, ...extra }
}

/** Waits until the mod has pinned at least `count` status lines; throws if the refresh never lands. */
async function waitForStatuses(statuses: readonly unknown[], count: number): Promise<void> {
  if (!(await pollUntil(() => statuses.length >= count, STATUS_WAIT))) {
    throw new Error(`the mod pinned fewer than ${count} status lines`)
  }
}

/**
 * Starts a main-chat mod whose engine reads `readStatus`, waits for its first refresh, and returns
 * the status lines it pinned. The mod is registered fresh, so its session.start always runs.
 */
async function pinnedAtStart(
  readStatus: () => Promise<string>,
): Promise<readonly (string | undefined)[]> {
  const root = await repository(scratch)
  const bridge = { ...engineBridge(root), readStatus }
  const { ctx, statuses } = modContext(root, engineFor(bridge))
  const start = captureMod().get("session.start") as SessionStartHandler
  await within(start(ctx, { cwd: root, isInteractive: false }, passThrough), "session start")
  await waitForStatuses(statuses, 1)
  return statuses
}

test("the status line shows an idle session when it has no run", () => {
  expect(statusLineText(undefined)).toBe(IDLE_STATUS_LINE)
})

test("the status line shows a running run's label and progress", () => {
  expect(statusLineText(snapshot("running"))).toBe(`${PRODUCT_NAME}: running · ${BAR}`)
})

test("the status line shows a run that is stopping as stop requested", () => {
  expect(statusLineText(snapshot("stopping"))).toBe(`${PRODUCT_NAME}: stop requested · ${BAR}`)
})

test("the status line shows a failed run with its cause after its progress", () => {
  expect(statusLineText(snapshot("failed", { reason: "gate failed: tests" }))).toBe(
    `${PRODUCT_NAME}: failed · ${BAR} · gate failed: tests`,
  )
})

test("a failed run's long cause is cut so the status line stays within the bridge bound", () => {
  const line = statusLineText(snapshot("failed", { reason: "x".repeat(LONG_CAUSE_CHARACTERS) }))
  expect(line.length).toBeLessThanOrEqual(MAX_STATUS_LINE_CHARACTERS)
  expect(line.startsWith(`${PRODUCT_NAME}: failed · ${BAR} · `)).toBe(true)
})

test("a status line whose cause is zero-width marks is still bounded to the bridge limit", async () => {
  // truncateReason measures display width, so combining marks pass its cap; the line bound must hold by length.
  const readError = `a${"\u0301".repeat(LONG_CAUSE_CHARACTERS)}`
  const line = statusLineText(snapshot("running", { readError }))
  expect(line.length).toBeLessThanOrEqual(MAX_STATUS_LINE_CHARACTERS)
  const statuses = await pinnedAtStart(() => Promise.resolve(line))
  expect(statuses.at(-1)).toBe(line)
})

test("a live run shows no cause even when a stale one is recorded", () => {
  expect(statusLineText(snapshot("running", { reason: "stale" }))).toBe(
    `${PRODUCT_NAME}: running · ${BAR}`,
  )
})

test("a run with an unreadable plan record is never pinned as healthy, in any phase", () => {
  const readError = "plan files unreadable: tasks/0101-first.md: EACCES"
  expect(statusLineText(snapshot("running", { readError }))).toBe(
    `${PRODUCT_NAME}: running · ${BAR} · unreadable: ${readError}`,
  )
  expect(statusLineText(snapshot("failed", { reason: "gate failed", readError }))).toBe(
    `${PRODUCT_NAME}: failed · ${BAR} · gate failed · unreadable: ${readError}`,
  )
  for (const phase of EVERY_RUN_STATE) {
    expect(statusLineText(snapshot(phase, { readError }))).toContain(`unreadable: ${readError}`)
  }
})

test("a status read without a session id rejects rather than reporting idle", async () => {
  const root = await scratch()
  await expect(readStatusLine(root, undefined)).rejects.toThrow("no Claude Code session id")
})

test("a session with no checkpoint reads the idle status line from the engine", async () => {
  const root = await repository(scratch)
  await withStateHome("phase4-status-idle-", async () => {
    expect(await readStatusLine(root, "ses_without_a_run")).toBe(IDLE_STATUS_LINE)
  })
})

test("the mod pins the idle line the engine reports at session start", async () => {
  const statuses = await pinnedAtStart(() => Promise.resolve(statusLineText(undefined)))
  expect(statuses.at(-1)).toBe(IDLE_STATUS_LINE)
})

test("the mod pins the running line the engine reports", async () => {
  const statuses = await pinnedAtStart(() => Promise.resolve(statusLineText(snapshot("running"))))
  expect(statuses.at(-1)).toBe(`${PRODUCT_NAME}: running · ${BAR}`)
})

test("the mod pins the stop-requested line the engine reports", async () => {
  const statuses = await pinnedAtStart(() => Promise.resolve(statusLineText(snapshot("stopping"))))
  expect(statuses.at(-1)).toBe(`${PRODUCT_NAME}: stop requested · ${BAR}`)
})

test("the mod pins the failed line the engine reports, with its cause", async () => {
  const failed = snapshot("failed", { reason: "gate failed" })
  const statuses = await pinnedAtStart(() => Promise.resolve(statusLineText(failed)))
  expect(statuses.at(-1)).toBe(`${PRODUCT_NAME}: failed · ${BAR} · gate failed`)
})

test("a status change reaches the prompt on the mod's next refresh", async () => {
  const root = await repository(scratch)
  let current = statusLineText(undefined)
  const bridge = { ...engineBridge(root), readStatus: () => Promise.resolve(current) }
  const { ctx, statuses, periodic } = modContext(root, engineFor(bridge))
  const start = captureMod().get("session.start") as SessionStartHandler
  await within(start(ctx, { cwd: root, isInteractive: false }, passThrough), "session start")
  await waitForStatuses(statuses, 1)
  expect(statuses.at(-1)).toBe(IDLE_STATUS_LINE)
  current = statusLineText(snapshot("running"))
  periodic[0]?.fire()
  await waitForStatuses(statuses, 2)
  expect(statuses.at(-1)).toBe(`${PRODUCT_NAME}: running · ${BAR}`)
})

test("a status the engine cannot read is pinned as unavailable in plain words", async () => {
  const statuses = await pinnedAtStart(() => Promise.reject(new Error("checkpoint is unreadable")))
  expect(statuses.at(-1)).toBe(`${PRODUCT_NAME}: status unavailable: an unexpected error occurred`)
})

test("a host_status reply without a status line is pinned as unavailable, never as a stale line", async () => {
  const root = await repository(scratch)
  const malformed = (name: string): Promise<unknown> => {
    if (name === BRIDGE_POLL_TOOL) {
      return Promise.resolve(toolResult({ ok: true, items: [], closed: true }))
    }
    return Promise.resolve(toolResult({ ok: true, queued: 0, closed: false, commands: [] }))
  }
  const { ctx, statuses } = modContext(root, malformed)
  const start = captureMod().get("session.start") as SessionStartHandler
  await within(start(ctx, { cwd: root, isInteractive: false }, passThrough), "session start")
  await waitForStatuses(statuses, 1)
  expect(statuses.at(-1)).toStartWith(`${PRODUCT_NAME}: status unavailable: `)
  expect(statuses.at(-1)).not.toContain(BRIDGE_STATUS_TOOL)
})

test("ending the session clears the pinned status line", async () => {
  const root = await repository(scratch)
  const hooks = captureMod()
  const { ctx, statuses } = modContext(root, engineFor(engineBridge(root)))
  const start = hooks.get("session.start") as SessionStartHandler
  await within(start(ctx, { cwd: root, isInteractive: false }, passThrough), "session start")
  await waitForStatuses(statuses, 1)
  const end = hooks.get("session.end") as SessionEndHandler
  await within(end(ctx, { reason: "exit" }, passThrough), "session end")
  expect(statuses.at(-1)).toBeUndefined()
})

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
  let release: (line: string) => void = () => undefined
  const pending = new Promise<string>((resolve) => {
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
