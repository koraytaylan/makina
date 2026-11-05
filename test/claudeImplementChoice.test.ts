import { expect, test } from "bun:test"
import { BRIDGE_COMMAND_TOOL } from "../src/claude/bridgeProtocol.ts"
import {
  IMPLEMENT_CHOICES_REQUEST_ARGUMENT,
  MOD_REQUEST_COMMAND_NAME,
} from "../src/claude/commandCatalog.ts"
import { DIALOG_OPTION_LIMIT } from "../src/claude/commandConfirm.ts"
import { PANE_TITLE } from "../src/claude/paneModel.ts"
import { IMPLEMENT_COMMAND_NAME } from "../src/commandText.ts"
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
import { type Json, toolResult } from "./claudeMcpHarness.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("claude-implement-choice-")

/** The start line the stubbed engine answers an implement run with. */
const START_LINE = "Implementing the picked plan."

/** Plans waiting to be implemented, in plan-number order. */
const WAITING = ["0001-first", "0002-second", "0003-third", "0004-fourth", "0005-fifth"]

/** One dialog the mod asked: its question, header and options. */
interface AskedDialog {
  readonly question: string
  readonly header: string | undefined
  readonly options: readonly string[]
}

/**
 * A main-chat session whose engine answers the implement-choices request with `waiting` (refusing it
 * when `waiting` is undefined) and records every implement run's arguments; each dialog is recorded
 * and answered by `answer`, which rejects to stand for a dismissal.
 */
async function implementSession(options: {
  readonly interactive: boolean
  readonly waiting: readonly string[] | undefined
  readonly answer?: (dialog: AskedDialog) => Promise<string>
}) {
  const root = await repository(scratch)
  const engine = engineFor(engineBridge(root))
  const runs: string[] = []
  const dialogs: AskedDialog[] = []
  const fake = modContext(root, (tool, args) => {
    if (tool === BRIDGE_COMMAND_TOOL && args.name === MOD_REQUEST_COMMAND_NAME) {
      return Promise.resolve(toolResult(choicesAnswer(String(args.args), options.waiting)))
    }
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

/** The engine's answer to a mod request: the waiting plans for the choices request, else a band read. */
function choicesAnswer(request: string, waiting: readonly string[] | undefined): Json {
  if (request !== IMPLEMENT_CHOICES_REQUEST_ARGUMENT) {
    return { ok: true, text: "null" }
  }
  if (waiting === undefined) {
    return { ok: false, reason: "command-failed", message: "the plans could not be read" }
  }
  return { ok: true, text: waiting.join("\n") }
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

test("an interactive bare implement with several plans waiting asks which, and starts the picked plan", async () => {
  const session = await implementSession({
    interactive: true,
    waiting: WAITING.slice(0, 2),
    answer: (dialog) => Promise.resolve(dialog.options[1] ?? ""),
  })
  expect(await implement(session, "")).toBe(START_LINE)
  expect(session.dialogs).toEqual([
    {
      question: `Which approved plan should ${PANE_TITLE} implement?`,
      header: PANE_TITLE,
      options: WAITING.slice(0, 2),
    },
  ])
  expect(session.runs).toEqual(["0002-second"])
})

test("with more than four plans waiting the dialog offers the first four and names the typed form for any other", async () => {
  const session = await implementSession({
    interactive: true,
    waiting: WAITING,
    answer: (dialog) => Promise.resolve(dialog.options[0] ?? ""),
  })
  expect(await implement(session, "")).toBe(START_LINE)
  expect(session.dialogs).toEqual([
    {
      question: `Which approved plan should ${PANE_TITLE} implement? The first ${DIALOG_OPTION_LIMIT} of ${WAITING.length} by plan number are listed; /${IMPLEMENT_COMMAND_NAME} <number> starts any other.`,
      header: PANE_TITLE,
      options: WAITING.slice(0, DIALOG_OPTION_LIMIT),
    },
  ])
  expect(session.runs).toEqual(["0001-first"])
})

test("a dismissed plan dialog, or typed text that is not an offered plan, runs nothing", async () => {
  const dismissed = await implementSession({ interactive: true, waiting: WAITING.slice(0, 2) })
  const cancelled = `/${IMPLEMENT_COMMAND_NAME} cancelled; nothing changed.`
  expect(await implement(dismissed, "")).toBe(cancelled)
  expect(dismissed.toasts).toContain(cancelled)
  expect(dismissed.runs).toEqual([])
  const typed = await implementSession({
    interactive: true,
    waiting: WAITING.slice(0, 2),
    answer: () => Promise.resolve("0005-fifth"),
  })
  expect(await implement(typed, "")).toBe(cancelled)
  expect(typed.runs).toEqual([])
})

test("a bare implement asks nothing with at most one plan waiting, in a non-interactive session, or when the plans cannot be read", async () => {
  const cases = [
    { interactive: true, waiting: WAITING.slice(0, 1) },
    { interactive: true, waiting: [] },
    { interactive: false, waiting: WAITING },
    { interactive: true, waiting: undefined },
  ]
  const outcomes = await Promise.all(
    cases.map(async (options) => {
      const session = await implementSession(options)
      const reply = await implement(session, "")
      return { reply, dialogs: session.dialogs, runs: session.runs }
    }),
  )
  expect(outcomes).toEqual(cases.map(() => ({ reply: START_LINE, dialogs: [], runs: [""] })))
})

test("an implement that names its plan asks nothing and runs that plan", async () => {
  const session = await implementSession({ interactive: true, waiting: WAITING })
  expect(await implement(session, "3")).toBe(START_LINE)
  expect(session.dialogs).toEqual([])
  expect(session.runs).toEqual(["3"])
})
