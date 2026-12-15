/**
 * A typed `/makina-approve` in the TUI: it asks first, as a press on the panel's approve line does, and
 * sends the server's command to the session unless the person already confirmed with `--yes`.
 */
import { expect, test } from "bun:test"
import { APPROVE_COMMAND_NAME, CONFIRM_FLAG } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { runApprove } from "../src/tuiApprove.ts"

/** What the person does at the confirmation, and what the host says of the session. */
interface Person {
  confirm?: boolean | undefined
  running?: boolean
  sendError?: Error
}

/** The host's word for the session's state. */
function sessionStatus(person: Person): string {
  if (person.running) {
    return "running"
  }
  return "idle"
}

/** A TUI context over a scripted confirmation that records what it was sent, told and asked. */
function tui(person: Person = {}, route: unknown = { type: "session", [SESSION_ID_FIELD]: "s1" }) {
  const sent: unknown[] = []
  const toasts: unknown[] = []
  const confirms: unknown[] = []
  let answer: boolean | undefined = true
  if ("confirm" in person) {
    answer = person.confirm
  }
  const context = {
    client: {
      session: {
        command: (input: unknown) => {
          sent.push(input)
          if (person.sendError !== undefined) {
            return Promise.reject(person.sendError)
          }
          return Promise.resolve()
        },
      },
    },
    data: { session: { status: () => sessionStatus(person) } },
    ui: {
      router: { current: () => route },
      toast: { show: (input: unknown) => toasts.push(input) },
      dialog: {
        confirm: (input: unknown) => {
          confirms.push(input)
          return Promise.resolve(answer)
        },
      },
    },
  } as unknown as TuiContext
  return { context, sent, toasts, confirms }
}

const QUESTION = "Approve plans/usage and squash-merge it into the configured base branch?"

test("a typed approve asks the approval's question, and a confirmation sends the server's command with the same arguments", async () => {
  const { context, sent, confirms } = tui()
  await runApprove(context, "plans/usage")
  expect(confirms).toEqual([
    {
      title: QUESTION,
      message: "Sends /makina-approve plans/usage to this session.",
      label: { confirm: "Approve it ✓", cancel: "Cancel" },
    },
  ])
  expect(sent).toEqual([
    {
      [SESSION_ID_FIELD]: "s1",
      name: APPROVE_COMMAND_NAME,
      text: "plans/usage",
      delivery: "steer",
    },
  ])
})

test("the start flag the person typed is kept, and a bare approve asks about every pending batch", async () => {
  const started = tui()
  await runApprove(started.context, "  plans/usage --start ")
  expect(started.confirms[0]).toMatchObject({
    title: `${QUESTION} If approval publishes exactly one plan, Makina will start implementing it automatically.`,
    label: { confirm: "Approve and start ✓" },
  })
  expect(started.sent[0]).toMatchObject({ text: "plans/usage --start" })
  const bare = tui()
  await runApprove(bare.context, undefined)
  expect(bare.confirms[0]).toMatchObject({
    title:
      "Approve every pending planning batch and squash-merge them into the configured base branch?",
  })
  expect(bare.sent[0]).toMatchObject({ text: "" })
})

test("with the confirm flag typed no question is asked, and the flag is not passed on", async () => {
  const { context, sent, confirms, toasts } = tui()
  await runApprove(context, `plans/usage ${CONFIRM_FLAG} --start`)
  expect(confirms).toEqual([])
  expect(sent[0]).toMatchObject({ text: "plans/usage --start" })
  expect(toasts[0]).toMatchObject({
    title: "Approve",
    message: "Sent /makina-approve plans/usage --start; its reply arrives in the conversation.",
  })
})

test("a cancelled or dismissed question sends nothing and says so", async () => {
  const people = [false, undefined].map((confirm) => tui({ confirm }))
  await Promise.all(people.map(({ context }) => runApprove(context, "plans/usage")))
  for (const { sent, toasts } of people) {
    expect(sent).toEqual([])
    expect(toasts).toEqual([
      expect.objectContaining({ message: "Approve cancelled; nothing changed.", variant: "info" }),
    ])
  }
})

test("no open session is refused before any question, and nothing is sent", async () => {
  const { context, sent, confirms, toasts } = tui({}, { type: "home" })
  await runApprove(context, "plans/usage")
  expect(confirms).toEqual([])
  expect(sent).toEqual([])
  expect(toasts).toEqual([
    expect.objectContaining({
      title: "Makina action refused",
      message: "Open a session first: the command is sent to it.",
      variant: "error",
    }),
  ])
})

test("a running session takes the command queued, and a send that fails is reported", async () => {
  const running = tui({ running: true })
  await runApprove(running.context, "plans/usage")
  expect(running.sent[0]).toMatchObject({ delivery: "queue" })
  const failing = tui({ sendError: new Error("the host refused it") })
  await runApprove(failing.context, "plans/usage")
  expect(failing.toasts).toEqual([
    expect.objectContaining({
      title: "Could not send Approve",
      message: "the host refused it",
      variant: "error",
    }),
  ])
})
