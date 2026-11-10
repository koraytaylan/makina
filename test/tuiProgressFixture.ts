import { spyOn } from "bun:test"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createSignal } from "solid-js"
import type { FactoryProgressSnapshot } from "../src/factoryProgress.ts"

const progressModule = await import("../src/factoryProgress.ts")
const dashboardModule = await import("../src/dashboard.ts")

/**
 * The host surfaces the footer reaches for the run panel: a reactive panel slot, as the
 * host's is, the focus commands dispatched, and the memory storage the footer remembers in.
 */
function panelHost() {
  const [active, setActive] = createSignal<{ name: string } | undefined>()
  const panel = {
    opens: [] as string[],
    closes: 0,
    get active() {
      return active()
    },
    set active(value: { name: string } | undefined) {
      setActive(value)
    },
  }
  const focused: string[] = []
  const remembered = new Map<string, object>()
  const host = {
    keymap: { dispatch: (id: string) => focused.push(id) },
    storage: {
      memory: (key: string, options: { initial: object }) => {
        const value = remembered.get(key) ?? options.initial
        remembered.set(key, value)
        return [value, (mutation: (draft: object) => void) => mutation(value)]
      },
    },
    ui: {
      panel: {
        current: () => active(),
        open: (name: string) => {
          panel.opens.push(name)
          setActive({ name })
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
        },
        muted: "#888888",
      },
    },
  } as unknown as TuiContext
  return { context, load, resolveRoot, tick: () => tick(), cleared, panel, focused }
}
