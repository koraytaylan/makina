import { expect, test } from "bun:test"
import {
  IMPLEMENT_COMMAND_NAME,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  STOP_COMMAND_NAME,
  SUMMARY_COMMAND_NAME,
} from "@makina/core/commandText.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import { BRIDGE_COMMAND_CALL } from "../src/bridgeProtocol.ts"
import { commandLabel, MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { scheduleRedraw } from "../src/modDelivery.ts"
import { PANE_ID, PANE_TITLE } from "../src/paneModel.ts"
import {
  captureMod,
  commandRunHandler,
  engineBridge,
  engineFor,
  modContext,
  passThrough,
  repository,
} from "./claudeBridgeHarness.ts"
import type { Json } from "./claudeMcpHarness.ts"
import { RECORDING_ELEMENTS } from "./claudeModUiHarness.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-mod-delivery-pane-")

/** The start line the stubbed engine answers each start command with. */
const START_LINE = "Run of 0001-widget started."

/**
 * A main-chat session over a real engine bridge on a fresh checkout, whose start commands answer
 * `start` (an ok start line by default); every pane open is recorded and placed.
 */
async function startSession(
  interactive: boolean,
  start: () => Json = () => ({ ok: true, text: START_LINE }),
) {
  const root = await repository(scratch)
  const engine = engineFor(engineBridge(root))
  const fake = modContext(root, (name, body) => {
    if (name === BRIDGE_COMMAND_CALL && String(body.name) !== MOD_REQUEST_COMMAND_NAME) {
      return start()
    }
    return engine(name, body)
  })
  const opened: unknown[] = []
  const transcript: string[] = []
  fake.ctx.ui.open = (pane) => {
    opened.push(pane)
    return Promise.resolve({ isPlaced: true })
  }
  fake.ctx.ui.resolve = () => RECORDING_ELEMENTS
  fake.ctx.ui.log = (text, options) => {
    if (options.to === "transcript") {
      transcript.push(text)
    }
  }
  const hooks = captureMod()
  const sessionStart = hooks.get("session.start") as (
    ctx: typeof fake.ctx,
    e: { readonly cwd: string; readonly isInteractive: boolean },
    next: typeof passThrough,
  ) => Promise<unknown>
  await sessionStart(fake.ctx, { cwd: root, isInteractive: interactive }, passThrough)
  const end = () =>
    (
      hooks.get("session.end") as (
        ctx: typeof fake.ctx,
        e: unknown,
        next: typeof passThrough,
      ) => Promise<unknown>
    )(fake.ctx, { reason: "test" }, passThrough)
  return { hooks, ctx: fake.ctx, opened, transcript, end }
}

for (const name of [PLAN_COMMAND_NAME, IMPLEMENT_COMMAND_NAME, REPAIR_COMMAND_NAME]) {
  test(`an interactive /${name} opens the dashboard pane after its ok reply, which stays its only output beside the echo of the command`, () =>
    withStateHome("claude-mod-delivery-pane-open-", async () => {
      const session = await startSession(true)
      try {
        const run = commandRunHandler(session.hooks, name)
        expect(await run(session.ctx, { args: "1" })).toEqual({ text: START_LINE })
        expect(session.opened).toEqual([{ id: PANE_ID, title: PANE_TITLE }])
        expect(session.transcript).toEqual([`${commandLabel(name)} 1`])
      } finally {
        await session.end()
      }
    }))
}

test("a refused start opens no pane", () =>
  withStateHome("claude-mod-delivery-pane-refused-", async () => {
    const refusal = "/makina-implement did not run: no Claude Code session id"
    const session = await startSession(true, () => ({
      ok: false,
      reason: "command-failed",
      message: refusal,
    }))
    try {
      const run = commandRunHandler(session.hooks, IMPLEMENT_COMMAND_NAME)
      expect(await run(session.ctx, { args: "1" })).toEqual({ text: refusal })
      expect(session.opened).toEqual([])
    } finally {
      await session.end()
    }
  }))

test("a start in a non-interactive session opens no pane", () =>
  withStateHome("claude-mod-delivery-pane-headless-", async () => {
    const session = await startSession(false)
    try {
      const run = commandRunHandler(session.hooks, IMPLEMENT_COMMAND_NAME)
      expect(await run(session.ctx, { args: "1" })).toEqual({ text: START_LINE })
      expect(session.opened).toEqual([])
    } finally {
      await session.end()
    }
  }))

test(`an interactive /${SUMMARY_COMMAND_NAME} page prints its text and opens no pane after it`, () =>
  withStateHome("claude-mod-delivery-pane-summary-", async () => {
    const session = await startSession(true)
    try {
      const run = commandRunHandler(session.hooks, SUMMARY_COMMAND_NAME)
      expect(await run(session.ctx, { args: "1" })).toEqual({ text: START_LINE })
      expect(session.opened).toEqual([])
    } finally {
      await session.end()
    }
  }))

test("scheduleRedraw uses the latest mod context for a queued redraw after reload", async () => {
  const { ctx: firstCtx } = modContext("/tmp/repo", () => ({ ok: true }))
  const { ctx: secondCtx } = modContext("/tmp/repo", () => ({ ok: true }))
  let releaseFirst!: () => void
  const firstPending = new Promise<void>((done) => {
    releaseFirst = done
  })
  let firstPanes = 0
  let secondPanes = 0
  firstCtx.ui.panes = async () => {
    firstPanes += 1
    await firstPending
    return []
  }
  secondCtx.ui.panes = () => {
    secondPanes += 1
    return Promise.resolve([])
  }
  const ac = new AbortController()
  scheduleRedraw(firstCtx, ac.signal)
  scheduleRedraw(secondCtx, ac.signal)
  releaseFirst()
  await Bun.sleep(0)
  await Bun.sleep(0)
  expect(firstPanes).toBe(1)
  expect(secondPanes).toBe(1)
})

test("reloading live mod preserves interactive flag and turnId from superseded session", () =>
  withStateHome("claude-mod-reload-preserves-", async () => {
    const root = await repository(scratch)
    const opened: unknown[] = []
    const aborts: unknown[] = []
    const { ctx: baseCtx } = modContext(root, (name, body) => {
      if (name === BRIDGE_COMMAND_CALL && String(body.name) !== MOD_REQUEST_COMMAND_NAME) {
        return { ok: true, text: "ok" }
      }
      return { ok: true, text: JSON.stringify({ now: null, plans: { count: 0, page: 1 } }) }
    })
    const ctx: typeof baseCtx = {
      ...baseCtx,
      turn: {
        abort: (input: { turnId: string }) => {
          aborts.push(input)
          return Promise.resolve({})
        },
      },
    }
    ctx.ui.open = (pane) => {
      opened.push(pane)
      return Promise.resolve({ isPlaced: true })
    }
    const hooks1 = captureMod()
    await (
      hooks1.get("session.start") as (
        c: typeof ctx,
        e: unknown,
        n: typeof passThrough,
      ) => Promise<unknown>
    )(ctx, { cwd: root, isInteractive: true }, passThrough)
    await (
      hooks1.get("turn.start") as (
        c: typeof ctx,
        e: unknown,
        n: typeof passThrough,
      ) => Promise<unknown>
    )(ctx, { turnId: "turn-42" }, passThrough)
    const hooks2 = captureMod()
    try {
      await commandRunHandler(hooks2, SUMMARY_COMMAND_NAME)(ctx, { args: "" })
      expect(opened).toContainEqual({ id: PANE_ID, title: PANE_TITLE })
      await commandRunHandler(hooks2, STOP_COMMAND_NAME)(ctx, { args: "--yes" })
      expect(aborts).toEqual([{ turnId: "turn-42" }])
    } finally {
      await (
        hooks2.get("session.end") as (
          c: typeof ctx,
          e: unknown,
          n: typeof passThrough,
        ) => Promise<unknown>
      )(ctx, { reason: "exit" }, passThrough)
    }
  }))
