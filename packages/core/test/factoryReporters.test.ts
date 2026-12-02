import { afterEach, expect, spyOn, test } from "bun:test"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { integrationGateReporter } from "../src/factoryReporters.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import type { GateProgress } from "../src/gateResult.ts"
import { type FactoryActivity, readFactoryActivity } from "../src/progress.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { Plan } from "../src/types.ts"
import { scratchDirectories } from "./execution.ts"

/** The reporters' documented milestone interval. */
const MILESTONE_INTERVAL_MS = 30_000
const JUST_INSIDE_INTERVAL_MS = MILESTONE_INTERVAL_MS - 1
const START_MS = 1_000_000
const GATE_TOTAL = 4
/** The gate reported exactly one full interval after the first milestone. */
const INTERVAL_DUE_GATE = 3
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

const factoryActivity = await import("../src/factoryActivity.ts")
const sessionActivity = await import("../src/sessionActivity.ts")
const restores: (() => void)[] = []
let clock = START_MS

afterEach(() => {
  for (const restore of restores.splice(0)) {
    restore()
  }
})

const scratch = scratchDirectories("makina-reporters-")

/** A run whose activity snapshot lives in a fresh fixture directory and whose milestones a fake host records. */
async function fixture(): Promise<{ deps: FactoryDeps; posts: string[] }> {
  const root = await scratch()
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
    [INVOKING_SESSION_ID_KEY]: PARENT_SESSION,
  } as FactoryDeps
  return { deps, posts }
}

/** Freeze the reporters' clock and record every activity write and milestone, passing them through to the real delivery. */
function record(): Recorder {
  const recorder: Recorder = { activities: [], milestones: [], pending: [] }
  const now = spyOn(Date, "now").mockImplementation(() => clock)
  const { writeRunActivity } = factoryActivity
  const activity = spyOn(factoryActivity, "writeRunActivity").mockImplementation(
    (owner, snapshot) => {
      recorder.activities.push(snapshot)
      const written = writeRunActivity(owner, snapshot)
      recorder.pending.push(written)
      return written
    },
  )
  const { roleMilestone } = sessionActivity
  const milestone = spyOn(sessionActivity, "roleMilestone").mockImplementation(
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
  return {
    index,
    total: GATE_TOTAL,
    gate: { name, command: "true", scope: "integration" },
    phase: "gate",
    step: name,
    command: "true",
    kind: "start",
  }
}

test("gate milestones post on the first report, after the interval and always on the final gate", async () => {
  clock = START_MS
  const { deps, posts } = await fixture()
  const recorder = record()
  const report = integrationGateReporter(deps, START_MS)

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
  expect(recorder.milestones[0]?.text).toStartWith(`Plan gates 1/${GATE_TOTAL} — gate-1 (`)
  expect(recorder.milestones[0]?.metadata).toEqual({
    stage: "gate",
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
  const activity = spyOn(factoryActivity, "writeRunActivity").mockImplementation(() =>
    reject("activity disk full"),
  )
  const milestone = spyOn(sessionActivity, "roleMilestone").mockImplementation(() =>
    reject("host unavailable"),
  )
  restores.push(
    () => now.mockRestore(),
    () => activity.mockRestore(),
    () => milestone.mockRestore(),
  )

  const gates = integrationGateReporter(deps, START_MS)
  // The reporter awaits its writes and milestones, so it resolves once they have all failed.
  await expect(gates(gate(1))).resolves.toBeUndefined()
  const settled = await Promise.allSettled(rejections)

  expect(activity).toHaveBeenCalledTimes(1)
  expect(milestone).toHaveBeenCalledTimes(1)
  // Each failed delivery was contained by the reporter, which resolved above.
  expect(settled.length).toBeGreaterThan(0)
  expect(settled.every((result) => result.status === "rejected")).toBe(true)
})
