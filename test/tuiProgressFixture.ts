import { spyOn } from "bun:test"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { FactoryProgressSnapshot } from "../src/factoryProgress.ts"

const progressModule = await import("../src/factoryProgress.ts")
const dashboardModule = await import("../src/dashboard.ts")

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
  const context = {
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
      },
    },
  } as unknown as TuiContext
  return { context, load, resolveRoot, tick: () => tick(), cleared }
}
