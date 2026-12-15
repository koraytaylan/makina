import { afterEach, expect, mock, spyOn, test } from "bun:test"
import type { HostNotice } from "@makina/core/hostNotice.ts"
import { noop } from "@makina/core/noop.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { registerHostNotices } from "../src/tuiHostNotice.ts"

const hostNoticeModule = await import("@makina/core/hostNotice.ts")
const dashboardModule = await import("@makina/core/dashboard.ts")

/** How long the test waits for both overlapping polls to settle. */
const SETTLE_BUDGET = { attempts: 100, intervalMs: 10 }

afterEach(() => {
  mock.restore()
})

/** The poll interval's handler, fired by hand; the real interval never runs. */
function capturedPoll(): () => void {
  let tick = noop
  const originalSetInterval = globalThis.setInterval
  spyOn(globalThis, "setInterval").mockImplementation(
    new Proxy(originalSetInterval, {
      apply(target, receiver: unknown, args: unknown[]) {
        const [handler, interval] = args
        tick = () => {
          if (typeof handler === "function") {
            Reflect.apply(handler, receiver, [])
          }
        }
        return Reflect.apply(target, receiver, [noop, interval])
      },
    }),
  )
  return () => tick()
}

test("overlapping ticks skip concurrent reads while one is in flight, and disposal drops late notices", async () => {
  const tick = capturedPoll()
  const rootSpy = spyOn(dashboardModule, "checkoutRoot").mockResolvedValue("root")
  const reads = [Promise.withResolvers<HostNotice>(), Promise.withResolvers<HostNotice>()]
  let read = 0
  const settledReads: number[] = []
  spyOn(hostNoticeModule, "readHostNotice").mockImplementation(() => {
    const index = read
    read += 1
    return (reads[index]?.promise ?? Promise.reject(new Error("unexpected read"))).finally(() => {
      settledReads.push(index)
    })
  })
  const toasts: string[] = []
  const context = {
    location: { directory: "root" },
    data: { location: { default: () => ({ directory: "root" }) } },
    ui: { toast: { show: (toast: { message: string }) => toasts.push(toast.message) } },
  } as unknown as TuiContext
  const stop = registerHostNotices(context)
  try {
    tick()
    tick()
    expect(await pollUntil(() => read === 1, SETTLE_BUDGET)).toBe(true)
    const notice = { at: Date.now() + 1, text: "a notice" }
    reads[0]?.resolve(notice)
    expect(await pollUntil(() => settledReads.length === 1, SETTLE_BUDGET)).toBe(true)
    expect(await pollUntil(() => toasts.length > 0, SETTLE_BUDGET)).toBe(true)
    expect(toasts).toEqual(["a notice"])
    expect(read).toBe(1)
    expect(rootSpy).toHaveBeenCalledTimes(1)
    tick()
    expect(await pollUntil(() => read === 2, SETTLE_BUDGET)).toBe(true)
    stop()
    reads[1]?.resolve({ at: Date.now() + 2, text: "after dispose" })
    expect(await pollUntil(() => settledReads.length === 2, SETTLE_BUDGET)).toBe(true)
    expect(toasts).toEqual(["a notice"])
  } finally {
    stop()
  }
})

test("notices are tracked per repository root so an older timestamp in repo B still shows after repo A", async () => {
  const tick = capturedPoll()
  let currentDir = "repo-a"
  spyOn(dashboardModule, "checkoutRoot").mockImplementation((dir) => Promise.resolve(dir))
  const noticeAt = (offset: number): HostNotice => ({
    at: Date.now() + offset,
    text: `notice-${offset}`,
  })
  spyOn(hostNoticeModule, "readHostNotice").mockImplementation((root) => {
    if (root === "repo-a") {
      return Promise.resolve(noticeAt(2))
    }
    return Promise.resolve(noticeAt(1))
  })
  const toasts: string[] = []
  const context = {
    location: {
      get directory() {
        return currentDir
      },
    },
    data: { location: { default: () => ({ directory: currentDir }) } },
    ui: { toast: { show: (toast: { message: string }) => toasts.push(toast.message) } },
  } as unknown as TuiContext
  const stop = registerHostNotices(context)
  try {
    tick()
    expect(await pollUntil(() => toasts.length === 1, SETTLE_BUDGET)).toBe(true)
    currentDir = "repo-b"
    tick()
    expect(await pollUntil(() => toasts.length === 2, SETTLE_BUDGET)).toBe(true)
    expect(toasts).toEqual(["notice-2", "notice-1"])
  } finally {
    stop()
  }
})
