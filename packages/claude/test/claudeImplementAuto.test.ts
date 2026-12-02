import { expect, test } from "bun:test"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { BRIDGE_COMMAND_TOOL } from "../src/bridgeProtocol.ts"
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

const scratch = scratchDirectories("claude-implement-auto-")

/** The start line the stubbed engine answers an implement run with. */
const START_LINE = "Implementing the picked plan."

/** One dialog the mod asked: its question, header and options. */
interface AskedDialog {
  readonly question: string
  readonly header: string | undefined
  readonly options: readonly string[]
}

/**
 * A main-chat session whose engine answers every implement run with the start line and records
 * each run's arguments; every dialog the mod asked is recorded and answered by `answer`, which
 * rejects to stand for a dismissal.
 */
async function implementSession(options: {
  readonly interactive: boolean
  readonly answer?: (dialog: AskedDialog) => Promise<string>
}) {
  const root = await repository(scratch)
  const engine = engineFor(engineBridge(root))
  const runs: string[] = []
  const dialogs: AskedDialog[] = []
  const fake = modContext(root, (tool, args) => {
    if (tool === BRIDGE_COMMAND_TOOL && args.name === IMPLEMENT_COMMAND_NAME) {
      runs.push(String(args.args))
      return Promise.resolve(toolResult({ ok: true, text: START_LINE }))
    }
    return engine(tool, args)
  })
  fake.ctx.ui.ask = (question, dialog) => {
    if (!("options" in dialog)) {
      return Promise.reject(new Error("the mod asked without a header"))
    }
    const asked = { question, header: dialog.header, options: dialog.options }
    dialogs.push(asked)
    return options.answer?.(asked) ?? Promise.reject(new Error("dismissed"))
  }
  const hooks = captureMod()
  await within(
    (hooks.get("session.start") as SessionStartHandler)(
      fake.ctx,
      { cwd: root, isInteractive: options.interactive },
      passThrough,
    ),
    "session start",
  )
  return { hooks, ctx: fake.ctx, toasts: fake.toasts, runs, dialogs }
}

/** Runs /makina-implement with `args` in the session and returns its reply text. */
async function implement(
  session: Awaited<ReturnType<typeof implementSession>>,
  args: string,
): Promise<string> {
  const reply = await commandRunHandler(session.hooks, IMPLEMENT_COMMAND_NAME)(session.ctx, {
    args,
  })
  return reply.text
}

test("a bare implement asks nothing and runs the command bare, so the engine starts auto mode", async () => {
  const session = await implementSession({ interactive: true })
  expect(await implement(session, "")).toBe(START_LINE)
  expect(session.dialogs).toEqual([])
  expect(session.runs).toEqual([""])
})

test("a non-interactive bare implement asks nothing either", async () => {
  const session = await implementSession({ interactive: false })
  expect(await implement(session, "")).toBe(START_LINE)
  expect(session.dialogs).toEqual([])
  expect(session.runs).toEqual([""])
})

test("an implement that names its plan asks nothing and runs that plan", async () => {
  const session = await implementSession({ interactive: true })
  expect(await implement(session, "3")).toBe(START_LINE)
  expect(session.dialogs).toEqual([])
  expect(session.runs).toEqual(["3"])
})
