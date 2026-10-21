import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { FactoryDeps } from "../src/factoryContext.ts"
import { integrationGateReporter, integrationReviewReporter } from "../src/factoryReporters.ts"
import type { GateProgress } from "../src/gates.ts"
import { type FactoryActivity, readFactoryActivity } from "../src/progress.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { Plan } from "../src/types.ts"

/** The reporters' documented milestone interval. */
const MILESTONE_INTERVAL_MS = 30_000
const JUST_INSIDE_INTERVAL_MS = MILESTONE_INTERVAL_MS - 1
const START_MS = 1_000_000
const ROUND = 2
const GATE_TOTAL = 4
/** The gate reported exactly one full interval after the first milestone. */
const INTERVAL_DUE_GATE = 3
const REVIEW_TOTAL = 3
const SLUG = "0001-reporters"
const PARENT_SESSION = "invoking-session"

interface Milestone {
  text: string
  metadata: Record<string, string | number | boolean | null> | undefined
}

interface Recorder {
  activities: FactoryActivity[]
  milestones: Milestone[]
  pending: Promise<unknown>[]
}

const factoryContext = await import("../src/factoryContext.ts")
const sessions = await import("../src/sessions.ts")
const roots: string[] = []
const restores: (() => void)[] = []
let clock = START_MS

afterEach(async () => {
  for (const restore of restores.splice(0)) restore()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/** A run whose activity snapshot lives in a fresh fixture directory and whose milestones a fake host records. */
async function fixture(): Promise<{ deps: FactoryDeps; posts: string[] }> {
  const root = await mkdtemp(join(tmpdir(), "makina-reporters-"))
  roots.push(root)
  const posts: string[] = []
  const api = {
    synthetic: (input: { description?: string }) => {
      posts.push(input.description ?? "")
      return Promise.resolve()
    },
  } as unknown as SessionApi
  const deps = {
    api,
    root,
    plan: { slug: SLUG } as Plan,
    invokingSessionID: PARENT_SESSION,
  } as FactoryDeps
  return { deps, posts }
}

/** Freeze the reporters' clock and record every activity write and milestone, passing them through to the real delivery. */
function record(): Recorder {
  const recorder: Recorder = { activities: [], milestones: [], pending: [] }
  const now = spyOn(Date, "now").mockImplementation(() => clock)
  const writeRunActivity = factoryContext.writeRunActivity
  const activity = spyOn(factoryContext, "writeRunActivity").mockImplementation(
    (owner, snapshot) => {
      recorder.activities.push(snapshot)
      const written = writeRunActivity(owner, snapshot)
      recorder.pending.push(written)
      return written
    },
  )
  const roleMilestone = sessions.roleMilestone
  const milestone = spyOn(sessions, "roleMilestone").mockImplementation(
    (api, parentId, text, metadata) => {
      recorder.milestones.push({ text, metadata })
      const posted = roleMilestone(api, parentId, text, metadata)
      recorder.pending.push(posted)
      return posted
    },
  )
  restores.push(
    () => now.mockRestore(),
    () => activity.mockRestore(),
    () => milestone.mockRestore(),
  )
  return recorder
}

function gate(index: number, name = `gate-${index}`): GateProgress {
  return { index, total: GATE_TOTAL, gate: { name, command: "true", scope: "integration" } }
}

test("gate milestones post on the first report, after the interval and always on the final gate", async () => {
  clock = START_MS
  const { deps, posts } = await fixture()
  const recorder = record()
  const report = integrationGateReporter(deps, ROUND, START_MS)

  report(gate(1))
  clock += JUST_INSIDE_INTERVAL_MS
  report(gate(2))
  clock += 1
  report(gate(INTERVAL_DUE_GATE))
  clock += 1
  report(gate(GATE_TOTAL, "final"))
  await Promise.allSettled(recorder.pending)

  // Every report writes its activity; only the first, interval-due and final reports post.
  expect(recorder.activities.map((activity) => [activity.label, activity.completed])).toEqual([
    ["gate-1", 0],
    ["gate-2", 1],
    ["gate-3", 2],
    ["final", GATE_TOTAL - 1],
  ])
  expect(recorder.activities.every((activity) => activity.stage === "gates")).toBe(true)
  expect(recorder.milestones.map(({ metadata }) => metadata?.index)).toEqual([
    1,
    INTERVAL_DUE_GATE,
    GATE_TOTAL,
  ])
  expect(recorder.milestones[0]?.text).toStartWith(`Integration gates 1/${GATE_TOTAL} — gate-1 (`)
  expect(recorder.milestones[0]?.metadata).toEqual({
    stage: "gate",
    round: ROUND,
    gate: "gate-1",
    index: 1,
    total: GATE_TOTAL,
  })
  expect(posts).toEqual(recorder.milestones.map(({ text }) => text))
  expect(await readFactoryActivity(deps.root, SLUG)).toMatchObject({
    stage: "gates",
    label: "final",
    completed: GATE_TOTAL - 1,
    total: GATE_TOTAL,
    startedAt: START_MS,
  })
})

test("review milestones relabel batches and post the completed review inside the interval", async () => {
  clock = START_MS
  const { deps, posts } = await fixture()
  const recorder = record()
  const report = integrationReviewReporter(deps, ROUND, START_MS)

  report({ completed: 0, total: REVIEW_TOTAL, label: "batch" })
  clock += 1
  report({ completed: 1, total: REVIEW_TOTAL, label: "batch" })
  clock += 1
  report({ completed: REVIEW_TOTAL, total: REVIEW_TOTAL, label: "synthesis tier 1" })
  await Promise.allSettled(recorder.pending)

  expect(recorder.activities.map((activity) => [activity.label, activity.completed])).toEqual([
    ["review batch", 0],
    ["review batch", 1],
    ["synthesis tier 1", REVIEW_TOTAL],
  ])
  expect(recorder.activities.every((activity) => activity.stage === "review")).toBe(true)
  expect(recorder.milestones.map(({ metadata }) => metadata)).toEqual([
    { stage: "review", round: ROUND, completed: 0, total: REVIEW_TOTAL },
    { stage: "review", round: ROUND, completed: REVIEW_TOTAL, total: REVIEW_TOTAL },
  ])
  expect(recorder.milestones[0]?.text).toStartWith(
    `Integration review 0/${REVIEW_TOTAL} review batch · `,
  )
  expect(recorder.milestones[1]?.text).toStartWith(
    `Integration review ${REVIEW_TOTAL}/${REVIEW_TOTAL} synthesis tier 1 · `,
  )
  expect(posts).toEqual(recorder.milestones.map(({ text }) => text))
  expect(await readFactoryActivity(deps.root, SLUG)).toMatchObject({
    stage: "review",
    label: "synthesis tier 1",
    completed: REVIEW_TOTAL,
  })
})

test("a non-final review report posts again once the full interval has elapsed", async () => {
  clock = START_MS
  const { deps } = await fixture()
  const recorder = record()
  const report = integrationReviewReporter(deps, ROUND, START_MS)

  report({ completed: 0, total: REVIEW_TOTAL, label: "batch" })
  clock += MILESTONE_INTERVAL_MS
  report({ completed: 1, total: REVIEW_TOTAL, label: "batch" })
  await Promise.allSettled(recorder.pending)

  expect(recorder.activities).toHaveLength(2)
  expect(recorder.milestones.map(({ metadata }) => metadata?.completed)).toEqual([0, 1])
  expect(recorder.milestones[1]?.text).toStartWith(
    `Integration review 1/${REVIEW_TOTAL} review batch · `,
  )
})

test("rejected activity writes and milestone deliveries never interrupt the reported work", async () => {
  clock = START_MS
  const { deps } = await fixture()
  const now = spyOn(Date, "now").mockImplementation(() => clock)
  const rejections: Promise<void>[] = []
  const reject = (reason: string): Promise<void> => {
    const rejection = Promise.reject(new Error(reason))
    rejections.push(rejection)
    return rejection
  }
  const activity = spyOn(factoryContext, "writeRunActivity").mockImplementation(() =>
    reject("activity disk full"),
  )
  const milestone = spyOn(sessions, "roleMilestone").mockImplementation(() =>
    reject("host unavailable"),
  )
  restores.push(
    () => now.mockRestore(),
    () => activity.mockRestore(),
    () => milestone.mockRestore(),
  )

  const gates = integrationGateReporter(deps, ROUND, START_MS)
  const review = integrationReviewReporter(deps, ROUND, START_MS)
  expect(() => gates(gate(1))).not.toThrow()
  expect(() =>
    review({ completed: REVIEW_TOTAL, total: REVIEW_TOTAL, label: "batch" }),
  ).not.toThrow()
  const settled = await Promise.allSettled(rejections)

  expect(activity).toHaveBeenCalledTimes(2)
  expect(milestone).toHaveBeenCalledTimes(2)
  expect(settled.map((result) => result.status)).toEqual([
    "rejected",
    "rejected",
    "rejected",
    "rejected",
  ])
})
