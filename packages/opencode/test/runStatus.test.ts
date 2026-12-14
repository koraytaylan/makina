import { expect, test } from "bun:test"
import { PARENT_ID_KEY, PROVIDER_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import {
  clearRunActivity,
  factoryActivity,
  observeRunActivity,
  writeRunActivity,
} from "@makina/core/factoryActivity.ts"
import { sweepLog } from "@makina/core/progress.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import type { Plan } from "@makina/core/types.ts"
import {
  ANCHOR_FRAME,
  anchorTitle,
  type OpenCodeSessionApi,
  STATUS_FRAME,
} from "../src/locationAnchor.ts"
import { startRunStatus } from "../src/runStatus.ts"

const POLLS = 400
const POLL_MS = 10
const SLUG = "0001-status"
/** A one-minute-and-one-second step, then a one-second step, in a sweep log. */
const SLOW_STEP_END_MS = 61_000
/** Sessions once a review sweep follows a gate sweep: the anchor and one child per sweep. */
const SESSIONS_WITH_REVIEW_SWEEP = 3
const FAST_STEP_END_MS = 62_000
const scratch = scratchDirectories("makina-run-status-")

/** A host whose held turns reach the hold once admitted and keep executing until interrupted. */
function statusHost() {
  const calls: string[] = []
  const created: Record<string, unknown>[] = []
  const titles = new Map<string, string>()
  const notes: { [SESSION_ID_FIELD]: string; text: string }[] = []
  const engagements = new Map<string, () => void>()
  const endings = new Map<string, () => void>()
  const api = {
    get: () =>
      Promise.resolve({
        directory: "/repo/invoking",
        model: { [PROVIDER_ID_KEY]: "test", id: "chosen" },
      }),
    create: (input: Record<string, unknown>) => {
      created.push(input)
      const id = `held-${created.length}`
      titles.set(id, String(input.title))
      return Promise.resolve({ id })
    },
    prompt: (input: { [SESSION_ID_FIELD]: string; text: string }) => {
      calls.push(`prompt ${input.sessionID} ${input.text.split("\n")[0]}`)
      queueMicrotask(() => engagements.get(input.sessionID)?.())
      return Promise.resolve({})
    },
    wait: (input: { [SESSION_ID_FIELD]: string }, options?: { signal?: AbortSignal }) =>
      new Promise<void>((resolve) => {
        endings.set(input.sessionID, resolve)
        options?.signal?.addEventListener("abort", () => resolve(), { once: true })
      }),
    update: (input: { [SESSION_ID_FIELD]: string; title: string }) => {
      titles.set(input.sessionID, input.title)
      return Promise.resolve({})
    },
    synthetic: (input: { [SESSION_ID_FIELD]: string; text: string }) => {
      notes.push({ [SESSION_ID_FIELD]: input.sessionID, text: input.text })
      return Promise.resolve({})
    },
    interrupt: (input: { [SESSION_ID_FIELD]: string }) => {
      calls.push(`interrupt ${input.sessionID}`)
      endings.get(input.sessionID)?.()
      return Promise.resolve()
    },
    remove: (input: { [SESSION_ID_FIELD]: string }) => {
      calls.push(`remove ${input.sessionID}`)
      return Promise.resolve()
    },
    holdExecution: (input: { [SESSION_ID_FIELD]: string }) => {
      const engaged = Promise.withResolvers<void>()
      engagements.set(input.sessionID, engaged.resolve)
      return { engaged: engaged.promise, release: () => calls.push(`release ${input.sessionID}`) }
    },
  } as unknown as OpenCodeSessionApi
  return { api, calls, created, titles, notes }
}

async function runStatusFixture() {
  const root = await scratch()
  const host = statusHost()
  const reports: string[] = []
  const stop = startRunStatus(host.api, {
    [PARENT_ID_KEY]: "invoking",
    root,
    slug: SLUG,
    report: (message) => reports.push(message),
    onHeld: () => undefined,
    onLost: (message) => reports.push(message),
    onFailure: (message) => reports.push(message),
  })
  const owner = { root, plan: { slug: SLUG } as Plan }
  const gate = (label: string, completed: number, startedAt: number) =>
    writeRunActivity(
      owner,
      factoryActivity({ stage: "gates", label, completed, total: 3, startedAt }),
    )
  return { host, reports, stop, owner, gate }
}

const until = (condition: () => boolean, what: string) =>
  pollUntil(condition, { attempts: POLLS, intervalMs: POLL_MS }).then((met) => {
    if (!met) {
      throw new Error(`timed out waiting for ${what}`)
    }
  })

test("the run anchor is the live status session and each host sweep gets an executing child under it", async () => {
  const h = await runStatusFixture()
  await until(() => h.host.created.length === 1, "the run status session")
  expect(h.host.created[0]).toMatchObject({ parentId: "invoking", title: anchorTitle(SLUG) })
  expect(h.host.calls).toContain(`prompt held-1 ${ANCHOR_FRAME}`)
  const started = Date.now()
  await h.gate("check", 0, started)
  // The sweep opens its own held child of the invoking chat, framed so a resumed turn never reaches a model.
  await until(() => h.host.created.length === 2, "the sweep's status session")
  // The sweep hangs under the run's anchor, whose child ending wakes no conversation's model.
  expect(h.host.created[1]).toMatchObject({ parentId: "held-1" })
  await until(() => h.host.calls.includes(`prompt held-2 ${STATUS_FRAME}`), "the sweep's held turn")
  await h.gate("fast-proof", 1, started)
  await h.gate("slow-proof", 2, started)
  // Titles follow the latest step on both sessions.
  await until(
    () => String(h.host.titles.get("held-1")).includes("gates 2/3 · slow-proof"),
    "the run title",
  )
  await until(
    () => String(h.host.titles.get("held-2")).includes("gates 2/3 · slow-proof"),
    "the sweep title",
  )
  expect(h.host.calls).not.toContain("interrupt held-2")
  await clearRunActivity(h.owner)
  // The ended sweep is released but kept, then its step log lands in its transcript.
  await until(() => h.host.notes.some((note) => note.sessionID === "held-2"), "the sweep log")
  expect(h.host.calls).toContain("interrupt held-2")
  expect(h.host.calls).toContain("release held-2")
  expect(h.host.calls).not.toContain("remove held-2")
  const log = h.host.notes.find((note) => note.sessionID === "held-2")?.text ?? ""
  const order = ["1/3 check", "2/3 fast-proof", "3/3 slow-proof"].map((step) => log.indexOf(step))
  expect(order.every((index) => index >= 0)).toBe(true)
  expect([...order].sort((left, right) => left - right)).toEqual(order)
  await until(() => String(h.host.titles.get("held-1")).endsWith("· working"), "the idle run title")
  await within(h.stop(), "the run status to stop")
  expect(h.host.calls).toContain("release held-1")
  expect(h.host.calls).not.toContain("remove held-1")
  expect(h.reports).toEqual([])
})

test("a new stage closes the previous sweep, and stopping closes the current one", async () => {
  const h = await runStatusFixture()
  await until(() => h.host.created.length === 1, "the run status session")
  await h.gate("check", 0, Date.now())
  await until(() => h.host.created.length === 2, "the gate sweep")
  await writeRunActivity(
    h.owner,
    factoryActivity({
      stage: "review",
      label: "review batch",
      completed: 0,
      total: 2,
      startedAt: Date.now(),
    }),
  )
  // The anchor, the gate sweep, then the review sweep.
  await until(() => h.host.created.length === SESSIONS_WITH_REVIEW_SWEEP, "the review sweep")
  await until(() => h.host.notes.some((note) => note.sessionID === "held-2"), "the gate sweep log")
  expect(h.host.calls).not.toContain("interrupt held-3")
  await within(h.stop(), "the run status to stop")
  expect(h.host.calls).toContain("release held-3")
  expect(h.host.notes.some((note) => note.sessionID === "held-3")).toBe(true)
  expect(h.host.calls).not.toContain("remove held-3")
  expect(h.host.calls).toContain("release held-1")
  expect(h.host.calls).not.toContain("remove held-1")
})

test("a sweep log lists every step in order with its wall-clock time", () => {
  const log = sweepLog(
    SLUG,
    {
      stage: "gates",
      steps: [
        { label: "check", position: 1, total: 2, startedAt: 0, endedAt: SLOW_STEP_END_MS },
        {
          label: "proof",
          position: 2,
          total: 2,
          startedAt: SLOW_STEP_END_MS,
          endedAt: FAST_STEP_END_MS,
        },
      ],
    },
    FAST_STEP_END_MS,
  )
  expect(log).toContain("gates finished")
  expect(log).toContain("- 1/2 check · 1m 1s")
  expect(log).toContain("- 2/2 proof · 1s")
})

test("a failing activity observer never fails the run's activity write", async () => {
  const root = await scratch()
  const owner = { root, plan: { slug: SLUG } as Plan }
  const seen: (string | undefined)[] = []
  const stopFailing = observeRunActivity(root, SLUG, () => {
    throw new Error("renderer failed")
  })
  const stopSeeing = observeRunActivity(root, SLUG, (activity) => seen.push(activity?.label))
  try {
    await writeRunActivity(
      owner,
      factoryActivity({ stage: "gates", label: "check", completed: 0, total: 1, startedAt: 0 }),
    )
    await clearRunActivity(owner)
  } finally {
    stopFailing()
    stopSeeing()
  }
  // Every observer still hears every snapshot, in order, including the clearing.
  expect(seen).toEqual(["check", undefined])
})

function retryingAnchorHost() {
  const host = statusHost()
  let droppedFirst = false
  let releaseSecondSweep!: () => void
  const heldSecond = new Promise<void>((resolve) => {
    releaseSecondSweep = resolve
  })
  const baseApi = host.api
  const api = {
    ...baseApi,
    wait: (input: { [SESSION_ID_FIELD]: string }, options?: { signal?: AbortSignal }) => {
      if (input.sessionID === "held-1" && !droppedFirst) {
        droppedFirst = true
        return Promise.resolve()
      }
      return baseApi.wait(input, options)
    },
    interrupt: async (input: { [SESSION_ID_FIELD]: string; resume: boolean }) => {
      if (input.sessionID === "held-3") {
        await heldSecond
      }
      return baseApi.interrupt?.(input)
    },
  } as unknown as OpenCodeSessionApi
  return { host, api, releaseSecondSweep: () => releaseSecondSweep() }
}

test("lost anchor retries before parenting child sweep on invoking session and stop drains closing sweeps", async () => {
  const root = await scratch()
  const { host, api, releaseSecondSweep } = retryingAnchorHost()
  const stop = startRunStatus(api, {
    [PARENT_ID_KEY]: "invoking",
    root,
    slug: SLUG,
    report: () => undefined,
    onHeld: () => undefined,
    onLost: () => undefined,
    onFailure: () => undefined,
  })
  const retryCount = 2
  await until(() => host.created.length === retryCount, "the replacement anchor")
  const owner = { root, plan: { slug: SLUG } as Plan }
  await writeRunActivity(
    owner,
    factoryActivity({ stage: "gates", label: "check", completed: 0, total: 1, startedAt: 1 }),
  )
  await until(() => host.created.length === SESSIONS_WITH_REVIEW_SWEEP, "the sweep child")
  expect(host.created[retryCount]).toMatchObject({ parentId: "held-2" })
  await writeRunActivity(
    owner,
    factoryActivity({
      stage: "review",
      label: "diff",
      completed: 0,
      total: 1,
      startedAt: retryCount,
    }),
  )
  let stopped = false
  const closing = stop().then(() => {
    stopped = true
  })
  await new Promise((done) => setTimeout(done, POLL_MS))
  expect(stopped).toBe(false)
  releaseSecondSweep()
  await within(closing, "stop after closing sweep drains")
  expect(stopped).toBe(true)
})
