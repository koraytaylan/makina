import { spyOn } from "bun:test"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { FactoryProgressSnapshot } from "@makina/core/factoryProgress.ts"
import { nowView } from "@makina/core/nowView.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import { inputs, NOW } from "@makina/core/test/nowViewFixture.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createSignal } from "solid-js"
import { SCENARIOS } from "./nowPanelScenarios.ts"
import { memoryStorage } from "./tuiMemory.ts"

const progressModule = await import("@makina/core/factoryProgress.ts")
const dashboardModule = await import("@makina/core/dashboard.ts")
const nowLoadModule = await import("@makina/core/nowViewLoad.ts")

interface ActivePanel {
  name: string
  [SESSION_ID_FIELD]?: string
}

/**
 * The host surfaces the footer reaches for the run panel: a reactive panel slot and route, as
 * the host's are, the focus commands dispatched, and the memory storage the footer remembers
 * in. Like the host, `navigate` closes a panel that belongs to the session it leaves.
 */
function panelHost() {
  const [active, setActive] = createSignal<ActivePanel | undefined>()
  const [route, setRoute] = createSignal<{ type: "session"; [SESSION_ID_FIELD]: string }>({
    type: "session",
    [SESSION_ID_FIELD]: FOOTER_SESSION,
  })
  const panel = {
    opens: [] as string[],
    closes: 0,
    get active() {
      return active()
    },
    set active(value: ActivePanel | undefined) {
      setActive(value)
    },
    navigate(sessionId: string) {
      setRoute({ type: "session", [SESSION_ID_FIELD]: sessionId })
      const panelSession = active()?.[SESSION_ID_FIELD]
      if (panelSession !== undefined && panelSession !== sessionId) {
        setActive(undefined)
      }
    },
    closeInHost() {
      setActive(undefined)
    },
    /** The host closes the panel before its route moves on, as it leaves the panel's session. */
    closeAndNavigate(sessionId: string) {
      setActive(undefined)
      setRoute({ type: "session", [SESSION_ID_FIELD]: sessionId })
    },
  }
  const focused: string[] = []
  const host = {
    keymap: { dispatch: (id: string) => focused.push(id) },
    storage: { memory: memoryStorage().memory },
    ui: {
      router: { current: route },
      panel: {
        current: () => active(),
        open: (name: string) => {
          panel.opens.push(name)
          setActive({ name, [SESSION_ID_FIELD]: route()[SESSION_ID_FIELD] })
          return true
        },
        close: () => {
          panel.closes += 1
          setActive(undefined)
        },
      },
      toast: { show: () => undefined },
    },
  }
  return { panel, focused, host }
}

/** The session the footer harness shows until a test navigates elsewhere. */
export const FOOTER_SESSION = "first"

export const INITIAL_PROGRESS: FactoryProgressSnapshot = {
  slug: "0001-progress",
  phase: "running",
  completed: 3,
  total: 8,
}

export function deferredProgress() {
  let resolve: (value: FactoryProgressSnapshot | undefined) => void = () => undefined
  let reject: (error: Error) => void = () => undefined
  const promise = new Promise<FactoryProgressSnapshot | undefined>(
    (resolvePromise, rejectPromise) => {
      resolve = resolvePromise
      reject = rejectPromise
    },
  )
  return { promise, resolve, reject }
}

/** The Now view of a checkout with nothing in it. */
export const NOTHING_RUNNING: NowView = nowView(inputs(), NOW)

/** The Now view of the scenario `name` of the run panel's tests. */
export function scenarioView(name: string): NowView {
  const found = SCENARIOS.find((candidate) => candidate.name === name)
  if (found === undefined) {
    throw new Error(`No scenario is called ${name}`)
  }
  return nowView(found.make(), NOW)
}

/** A run at work: one block, whose reason to open the panel is its work. */
export const WORKING_VIEW: NowView = scenarioView("an implementing run")

/** A run that failed: one block, whose reason to open the panel is that it needs a person. */
export const FAILED_VIEW: NowView = scenarioView("a failed run")

export function footerHarness(sessionRoot = () => "session-root") {
  let tick: () => void = () => undefined
  const originalSetInterval = globalThis.setInterval
  const capturedSetInterval = new Proxy(originalSetInterval, {
    apply(target, receiver: unknown, args: unknown[]) {
      const [handler, interval, ...parameters] = args
      tick = () => {
        if (typeof handler === "function") {
          Reflect.apply(handler, receiver, parameters)
        }
      }
      return Reflect.apply(target, receiver, [() => undefined, interval])
    },
  })
  spyOn(globalThis, "setInterval").mockImplementation(capturedSetInterval)
  const cleared = spyOn(globalThis, "clearInterval")
  const load = spyOn(progressModule, "loadFactoryProgress").mockResolvedValue(INITIAL_PROGRESS)
  const work = spyOn(nowLoadModule, "loadNowView").mockResolvedValue(WORKING_VIEW)
  const resolveRoot = spyOn(dashboardModule, "checkoutRoot").mockImplementation((directory) =>
    Promise.resolve(directory),
  )
  const { panel, focused, host } = panelHost()
  const context = {
    ...host,
    data: {
      session: { get: () => ({ location: { directory: sessionRoot() } }) },
      location: { default: () => ({ directory: "default-root" }) },
    },
    theme: {
      hue: { accent: { 400: "#57a3ff" } },
      text: {
        feedback: {
          error: { base: "#ff0000" },
          warning: { base: "#ffaa00" },
          success: { base: "#00ff00" },
          info: { base: "#0000ff" },
        },
        muted: "#888888",
      },
    },
  } as unknown as TuiContext
  return { context, load, work, resolveRoot, tick: () => tick(), cleared, panel, focused }
}
