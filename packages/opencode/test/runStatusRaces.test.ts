/**
 * Tests for `startRunStatus` concurrency races: ignoring late callbacks after `close()`, and never
 * retitling an older superseded sweep session using a newer sweep's activity snapshot.
 */
import { expect, test } from "bun:test"
import { PARENT_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { factoryActivity, writeRunActivity } from "@makina/core/factoryActivity.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import type { Plan } from "@makina/core/types.ts"
import type { OpenCodeSessionApi } from "../src/locationAnchor.ts"
import { startRunStatus } from "../src/runStatus.ts"
import { recordSweepStep, type Sweep } from "../src/runStatusSweep.ts"

const SLUG = "0001-races"
const FIRST_START_MS = 1000
const SECOND_START_MS = 2000
const POLLS = 200
const POLL_MS = 5
const scratch = scratchDirectories("makina-run-status-race-")

function raceHost(root: string) {
  const firstCreate = Promise.withResolvers<{ id: string }>()
  const updates: { id: string; title: string }[] = []
  const engagements = new Map<string, () => void>()
  const endings = new Map<string, () => void>()
  let childCount = 0
  const api = {
    create: ({ title }: { title: string }) => {
      if (title.includes("location")) {
        return Promise.resolve({ id: "anchor-1" })
      }
      childCount += 1
      if (childCount === 1) {
        return firstCreate.promise
      }
      return Promise.resolve({ id: `child-${childCount}` })
    },
    get: () => Promise.resolve({ directory: root, model: "test/m" }),
    prompt: ({ [SESSION_ID_FIELD]: id }: { [SESSION_ID_FIELD]: string }) => {
      queueMicrotask(() => engagements.get(id)?.())
      return Promise.resolve({})
    },
    wait: (
      { [SESSION_ID_FIELD]: id }: { [SESSION_ID_FIELD]: string },
      options?: { signal?: AbortSignal },
    ) =>
      new Promise<void>((resolve) => {
        endings.set(id, resolve)
        options?.signal?.addEventListener("abort", () => resolve(), { once: true })
      }),
    update: ({ [SESSION_ID_FIELD]: id, title }: { [SESSION_ID_FIELD]: string; title: string }) => {
      updates.push({ id, title })
      return Promise.resolve({})
    },
    synthetic: () => Promise.resolve({}),
    interrupt: ({ [SESSION_ID_FIELD]: id }: { [SESSION_ID_FIELD]: string }) => {
      endings.get(id)?.()
      return Promise.resolve()
    },
    remove: () => Promise.resolve(),
    holdExecution: ({ [SESSION_ID_FIELD]: id }: { [SESSION_ID_FIELD]: string }) => {
      const engaged = Promise.withResolvers<void>()
      engagements.set(id, engaged.resolve)
      return { engaged: engaged.promise, release: () => undefined }
    },
  } as unknown as OpenCodeSessionApi
  return { api, firstCreate, updates, children: () => childCount }
}

test("startRunStatus does not retitle a superseded sweep session with newer sweep activity", async () => {
  const root = await scratch()
  const host = raceHost(root)
  const owner = { root, plan: { slug: SLUG } as Plan }
  await writeRunActivity(
    owner,
    factoryActivity({
      stage: "gates",
      label: "lint",
      completed: 0,
      total: 1,
      startedAt: FIRST_START_MS,
    }),
  )
  const held = Promise.withResolvers<void>()
  const stop = startRunStatus(host.api, {
    root,
    slug: SLUG,
    [PARENT_ID_KEY]: "parent-1",
    onHeld: () => held.resolve(),
    onLost: () => undefined,
    onFailure: () => undefined,
    report: () => undefined,
  })
  try {
    await within(held.promise, "anchor held")
    await writeRunActivity(
      owner,
      factoryActivity({
        stage: "review",
        label: "diff",
        completed: 0,
        total: 1,
        startedAt: SECOND_START_MS,
      }),
    )
    await pollUntil(() => host.children() >= 2, { attempts: POLLS, intervalMs: POLL_MS })
    host.firstCreate.resolve({ id: "child-1" })
    await Bun.sleep(POLL_MS * 2)
    expect(host.updates.some((u) => u.id === "child-1" && u.title.includes("review"))).toBe(false)
  } finally {
    await stop()
  }
  const updatesBeforePostClose = host.updates.length
  await Bun.sleep(POLL_MS)
  expect(host.updates.length).toBe(updatesBeforePostClose)
})

test("recordSweepStep clamps position to total on same-label progress updates", () => {
  const sweep: Sweep = {
    stage: "gates",
    startedAt: FIRST_START_MS,
    steps: [{ label: "check", position: 1, total: 2, startedAt: FIRST_START_MS }],
    session: Promise.resolve(undefined),
  }
  recordSweepStep(
    sweep,
    factoryActivity({
      stage: "gates",
      label: "check",
      completed: 2,
      total: 2,
      startedAt: FIRST_START_MS,
    }),
  )
  expect(sweep.steps[0]?.position).toBe(2)
})

const ANCHOR_RECOVERY_WAIT_MS = 20

function lostAnchorHost(root: string) {
  let childCount = 0
  let droppedFirstAnchor = false
  const replacementCreated = Promise.withResolvers<{ id: string }>()
  const engagements = new Map<string, () => void>()
  const created: Array<{ id: string; parentId?: string }> = []
  const endings = new Map<string, () => void>()
  const api = {
    create: ({ title, [PARENT_ID_KEY]: parentId }: { title: string; [PARENT_ID_KEY]?: string }) => {
      childCount += 1
      const id = `sess-${childCount}`
      if (title.includes("location") && childCount > 1) {
        return replacementCreated.promise.then((res) => {
          created.push({ id: res.id, parentId })
          return res
        })
      }
      created.push({ id, parentId })
      return Promise.resolve({ id })
    },
    get: () => Promise.resolve({ directory: root, model: "test/m" }),
    prompt: ({ [SESSION_ID_FIELD]: id }: { [SESSION_ID_FIELD]: string }) => {
      queueMicrotask(() => engagements.get(id)?.())
      return Promise.resolve({})
    },
    wait: ({ [SESSION_ID_FIELD]: id }: { [SESSION_ID_FIELD]: string }) =>
      new Promise<void>((resolve) => {
        if (id === "sess-1" && !droppedFirstAnchor) {
          droppedFirstAnchor = true
          resolve()
          return
        }
        endings.set(id, resolve)
      }),
    update: () => Promise.resolve({}),
    synthetic: () => Promise.resolve({}),
    interrupt: ({ [SESSION_ID_FIELD]: id }: { [SESSION_ID_FIELD]: string }) => {
      endings.get(id)?.()
      return Promise.resolve()
    },
    remove: () => Promise.resolve(),
    holdExecution: ({ [SESSION_ID_FIELD]: id }: { [SESSION_ID_FIELD]: string }) => {
      const engaged = Promise.withResolvers<void>()
      engagements.set(id, engaged.resolve)
      return { engaged: engaged.promise, release: () => undefined }
    },
  } as unknown as OpenCodeSessionApi
  return { api, created, replacementCreated }
}

test("onLost clears the lost anchor so sweeps started mid-recovery wait for the replacement anchor", async () => {
  const root = await scratch()
  const { api, created, replacementCreated } = lostAnchorHost(root)
  const lost = Promise.withResolvers<void>()
  const stop = startRunStatus(api, {
    root,
    slug: SLUG,
    [PARENT_ID_KEY]: "parent-1",
    onHeld: () => undefined,
    onLost: () => lost.resolve(),
    onFailure: () => undefined,
    report: () => undefined,
  })
  try {
    await within(lost.promise, "first anchor lost")
    await writeRunActivity(
      { root, plan: { slug: SLUG } as Plan },
      factoryActivity({ stage: "gates", label: "lint", completed: 0, total: 1, startedAt: 100 }),
    )
    await Bun.sleep(ANCHOR_RECOVERY_WAIT_MS)
    expect(created.some((entry) => entry.parentId === "parent-1")).toBe(false)
    replacementCreated.resolve({ id: "anchor-replacement" })
    await pollUntil(() => created.some((entry) => entry.parentId === "anchor-replacement"), {
      attempts: POLLS,
      intervalMs: POLL_MS,
    })
  } finally {
    await stop()
  }
})
