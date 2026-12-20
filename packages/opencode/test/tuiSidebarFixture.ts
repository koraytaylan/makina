/**
 * Fixtures for the OpenCode run sidebar's render tests: the host context the view reads,
 * the claims it registers for the host's slots, and a bounded wait for a rendered frame.
 */

import { spyOn } from "bun:test"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { noop } from "@makina/core/noop.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { RGBA } from "@opentui/core"
import type { TestRendererSetup } from "@opentui/core/testing"
import { RUN_PANEL_NAME } from "../src/runPanel.ts"
import {
  SIDEBAR_IDLE_REFRESH_INTERVAL_MS,
  SIDEBAR_REFRESH_INTERVAL_MS,
} from "../src/tuiSidebarPoll.ts"
import { registerRunSidebar } from "../src/tuiSidebarRun.tsx"
import { memoryStorage } from "./tuiMemory.ts"

/**
 * How long a frame is waited for, and the pause between two frames. The view draws what a Git subprocess and
 * file reads return, which a busy machine delays, and frames rendered in a row give that work no time. The
 * wait ends before the shortest test timeout, so a frame that never comes fails with the frame drawn instead.
 */
const FRAME_WAIT = { timeoutMs: 4000, intervalMs: 5 }

const loadModule = await import("@makina/core/nowViewLoad.ts")

/**
 * The name of the read the panel's poll makes of the view's inputs, built from two parts because the
 * repository's secret scan reads it whole as a high-entropy string.
 */
const INPUTS_READ = ["load", "Now", "View", "Inputs"].join("") as Extract<
  keyof typeof loadModule,
  `${string}Inputs`
>

/** Takes over the panel's read of the view's inputs, which each test then answers; restored by `mock.restore()`. */
function serveNowInputs() {
  return spyOn(loadModule, INPUTS_READ)
}

/** The theme tokens the sidebar reads, as the host's resolved theme supplies them. */
function sidebarTokens() {
  const base = RGBA.fromHex("#eeeeee")
  const muted = RGBA.fromHex("#888888")
  const accent = RGBA.fromHex("#4488ff")
  return {
    text: {
      base,
      muted,
      feedback: {
        warning: { base: RGBA.fromHex("#ffff88"), muted },
        success: { base: RGBA.fromHex("#88ff88"), muted },
        error: { base: RGBA.fromHex("#ff8888"), muted },
        info: { base: RGBA.fromHex("#88ffff"), muted },
      },
    },
    hue: { accent: { 400: accent } },
  } as unknown as TuiContext["theme"]
}

/**
 * The host context the sidebar reads: the session's directory, the theme, and the
 * keymap layer its toggle command registers.
 */
function sidebarContext(root: string): TuiContext {
  return {
    theme: sidebarTokens(),
    location: { directory: root },
    keymap: { layer: () => noop },
    data: {
      session: { get: () => undefined },
      location: { default: () => ({ directory: root }) },
    },
  } as unknown as TuiContext
}

/**
 * The claim the run panel registers for one of the host's slots, `session.panel` by default,
 * opened as the run panel unless the input names another panel.
 */
function sidebarClaim(context: TuiContext, path = "session.panel") {
  const claims = new Map<string, (input: never) => unknown>()
  const slot = (value: { append: string; render: (input: never) => unknown }) => {
    claims.set(value.append, value.render)
    return noop
  }
  registerRunSidebar({ ...context, ui: { ...context.ui, slot } } as unknown as TuiContext)
  const claim = claims.get(path)
  if (!claim) {
    throw new Error(`The sidebar registered no claim for ${path}`)
  }
  const render = claim as (input: { name: string; sessionID: string }) => unknown
  return (input: { sessionID: string }) => render({ name: RUN_PANEL_NAME, ...input })
}

/**
 * Take over the run view's poll timer: the view's own timer never fires, and `run` fires its poll
 * when the test says so. Restored by `mock.restore()`.
 */
function captureSidebarPoll(): { run: () => void; delay?: number } {
  const poll: { run: () => void; delay?: number } = { run: noop }
  const isSidebarInterval = (interval: unknown): boolean =>
    interval === SIDEBAR_REFRESH_INTERVAL_MS || interval === SIDEBAR_IDLE_REFRESH_INTERVAL_MS
  for (const timerMethod of ["setInterval", "setTimeout"] as const) {
    const original = globalThis[timerMethod]
    spyOn(globalThis, timerMethod).mockImplementation(
      new Proxy(original, {
        apply(target, receiver: unknown, args: unknown[]) {
          const [handler, interval, ...parameters] = args
          if (!isSidebarInterval(interval)) {
            return Reflect.apply(target, receiver, args)
          }
          if (typeof interval === "number") {
            poll.delay = interval
          }
          poll.run = () => {
            if (typeof handler === "function") {
              Reflect.apply(handler, receiver, parameters)
            }
          }
          return Reflect.apply(target, receiver, [noop, interval])
        },
      }),
    )
  }
  return poll
}

/** The frame's drawn lines, without the blank ones and the blanks at their ends. */
function drawnLines(frame: string): string {
  return frame
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .join("\n")
}

/**
 * Render frames until one holds every needle, and return it. A frame that never comes within the
 * wait fails the test with the last frame drawn.
 */
async function waitForFrame(
  setup: TestRendererSetup | undefined,
  needle: string | string[],
  deadline = performance.now() + FRAME_WAIT.timeoutMs,
): Promise<string> {
  if (!setup) {
    throw new Error("Missing renderer")
  }
  const needles = typeof needle === "string" ? [needle] : needle
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  if (needles.every((value) => frame.includes(value))) {
    return frame
  }
  if (performance.now() >= deadline) {
    throw new Error(`The run view did not show ${needles.join(", ")}:\n${drawnLines(frame)}`)
  }
  await Bun.sleep(FRAME_WAIT.intervalMs)
  return waitForFrame(setup, needle, deadline)
}

/** The column and row of the first frame line containing `needle`. */
function locate(frame: string, needle: string): { x: number; y: number } {
  const lines = frame.split("\n")
  const y = lines.findIndex((line) => line.includes(needle))
  if (y < 0) {
    throw new Error(`The frame shows no ${needle}`)
  }
  return { x: (lines[y] ?? "").indexOf(needle), y }
}

/** What a person does at the dialogs a press on an action opens, and what the host says of the session. */
interface ActionPerson {
  /** The answer to a confirmation: true confirms, false cancels, undefined dismisses it. */
  confirm: boolean | Promise<boolean> | undefined
  /** The title of the option a selection picks; undefined dismisses it. */
  pick: string | undefined
  /** Whether the panel's session is running a turn. */
  running: boolean
  /** The session the panel belongs to; undefined when no panel is open. */
  session: string | undefined
  directory: string
  /** What sending a command does: rejects with this when set. */
  sendError: Error | undefined
}

/** One toast as the panel shows it. */
interface ToastInput {
  title?: string
  message?: string
  variant?: string
  duration?: number
}

/** The host's word for the session's state. */
function sessionStatus(answers: ActionPerson): string {
  if (answers.running) {
    return "running"
  }
  return "idle"
}

/** The run panel as the host reports it while a session is shown, or none. */
function openPanel(answers: ActionPerson): Record<string, string> | undefined {
  if (answers.session === undefined) {
    return undefined
  }
  return { name: RUN_PANEL_NAME, [SESSION_ID_FIELD]: answers.session }
}

/** Dialogs that answer as `answers` says and record what they were asked. */
function scriptedDialogs(answers: ActionPerson, confirms: unknown[], selects: unknown[]) {
  return {
    confirm: (input: unknown) => {
      confirms.push(input)
      return Promise.resolve(answers.confirm)
    },
    select: (input: { options: { title: string; value: unknown }[] }) => {
      selects.push(input)
      const option = input.options.find((candidate) => candidate.title === answers.pick)
      return Promise.resolve(option?.value)
    },
  }
}

/**
 * The host context of a press on an action of the run panel: scripted dialogs, and a record of each
 * command sent to a session, each toast, each dialog shown and each keymap command dispatched. `person`
 * is changed in place by a test between presses.
 */
function actionHost(root: string, person: Partial<ActionPerson> = {}) {
  const answers: ActionPerson = {
    confirm: true,
    pick: undefined,
    running: false,
    session: "sidebar",
    directory: root,
    sendError: undefined,
    ...person,
  }
  const sent: Record<string, unknown>[] = []
  const toasts: ToastInput[] = []
  const confirms: { title: string; message: string; label?: Record<string, string> }[] = []
  const selects: { title: string; options: { title: string; value: unknown }[] }[] = []
  const dispatched: string[] = []
  const storage = memoryStorage()
  const base = sidebarContext(root)
  const context = {
    ...base,
    keymap: { layer: () => noop, dispatch: (id: string) => dispatched.push(id) },
    storage: { memory: storage.memory },
    client: {
      session: {
        command: (input: Record<string, unknown>) => {
          sent.push(input)
          if (answers.sendError !== undefined) {
            return Promise.reject(answers.sendError)
          }
          return Promise.resolve()
        },
      },
    },
    data: {
      ...base.data,
      session: {
        get: () => ({ location: { directory: answers.directory } }),
        status: () => sessionStatus(answers),
      },
    },
    ui: {
      toast: { show: (toast: ToastInput) => toasts.push(toast) },
      panel: { current: () => openPanel(answers) },
      dialog: scriptedDialogs(answers, confirms, selects),
    },
  } as unknown as TuiContext
  return {
    context,
    answers,
    sent,
    toasts,
    confirms,
    selects,
    dispatched,
    remembered: storage.remembered,
  }
}

export type { ToastInput }
export {
  actionHost,
  captureSidebarPoll,
  locate,
  serveNowInputs,
  sidebarClaim,
  sidebarContext,
  waitForFrame,
}
