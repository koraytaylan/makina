import { afterEach, expect, spyOn, test } from "bun:test"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { gateMilestones, integrationGateReporter } from "../src/factoryReporters.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import type { GateProgress } from "../src/gateResult.ts"
import { runGates } from "../src/gates.ts"
import { noop } from "../src/noop.ts"
import { type FactoryActivity, readFactoryActivity } from "../src/progress.ts"
import { repairProofReport } from "../src/repairCard.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { Plan } from "../src/types.ts"
import { removeFixtures, scratchDirectories } from "./execution.ts"
import { checkout, gatesDirectories } from "./gatesFixtures.ts"
import { within } from "./timing.ts"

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
  return removeFixtures(gatesDirectories.splice(0))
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

test("a responsive chat sees the first gate, interval updates and the last gate", async () => {
  clock = START_MS
  const { deps, posts } = await fixture()
  const recorder = record()
  await using notices = gateMilestones(deps.api, PARENT_SESSION, deps.taskSignal)
  const report = integrationGateReporter(deps, START_MS, notices.post)

  report(gate(1))
  await Promise.all(recorder.pending)
  clock += JUST_INSIDE_INTERVAL_MS
  report(gate(2))
  clock += 1
  report(gate(INTERVAL_DUE_GATE))
  await Promise.all(recorder.pending)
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

test("a busy chat gets only the newest pending step, and a stop cancels both active and pending notices", async () => {
  const { deps, posts } = await fixture()
  const controller = new AbortController()
  deps.taskSignal = controller.signal
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const stalled = Promise.withResolvers<void>()
  let request: AbortSignal | undefined
  deps.api.synthetic = (input, options) => {
    posts.push(input.description ?? "")
    if (posts.length === 1) {
      first.resolve()
      return held.promise
    }
    request = options?.signal
    second.resolve()
    return stalled.promise
  }
  try {
    await using notices = gateMilestones(deps.api, PARENT_SESSION, deps.taskSignal)
    const report = integrationGateReporter(deps, START_MS, notices.post)
    report(gate(1))
    await within(first.promise, "first notice")
    report({ ...gate(2), kind: "wait" })
    report(gate(GATE_TOTAL))
    await factoryActivity.clearRunActivity(deps)
    expect(posts).toHaveLength(1)
    held.resolve()
    await within(second.promise, "newest notice")
    report({ ...gate(GATE_TOTAL), kind: "wait" })
    controller.abort()
    expect(request?.aborted).toBe(true)
  } finally {
    held.resolve()
    stalled.resolve()
  }
  expect(posts).toEqual([
    expect.stringContaining("gate-1"),
    expect.stringContaining(`gate-${GATE_TOTAL}`),
  ])
  expect(sessionActivity.takeActivityWarnings(deps.api, PARENT_SESSION)).toEqual([])
})

test("setup and a cache hit both reach the repair card while chat waits on the first notice", async () => {
  const { deps, posts } = await fixture()
  const root = await checkout()
  const held = Promise.withResolvers<void>()
  deps.api.synthetic = (input) => {
    posts.push(input.description ?? "")
    return held.promise
  }
  const shown: string[] = []
  await using notices = gateMilestones(deps.api, PARENT_SESSION)
  const proof = {
    name: "lint",
    command: "true",
    inputs: ["input"],
    setup: [{ name: "prepare", command: "true" }],
  }
  const run = runGates([proof, proof], root, noop, {
    rejectCheckoutChanges: true,
    readOnlyObservers: true,
    onProgress: repairProofReport(notices.post, (_stage, note) => shown.push(note ?? "")),
  })
  try {
    const results = await within(run, "setup, gate and cache lookup")
    expect(results[0]).toMatchObject({ passed: true })
    expect(results[1]).toMatchObject({ passed: true, reused: true })
    expect(shown).toEqual([
      "running lint: true",
      "preparing prepare: true",
      "running lint: true",
      "running lint: true",
    ])
    expect(posts).toEqual(["Repair proof running lint: true"])
  } finally {
    held.resolve()
    await within(run, "gate cleanup")
  }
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

  {
    await using notices = gateMilestones(deps.api, PARENT_SESSION, deps.taskSignal)
    const gates = integrationGateReporter(deps, START_MS, notices.post)
    gates(gate(1))
    await Promise.resolve()
  }
  const settled = await Promise.allSettled(rejections)

  expect(activity).toHaveBeenCalledTimes(1)
  expect(milestone).toHaveBeenCalledTimes(1)
  // Each failed delivery was contained by the reporter, which resolved above.
  expect(settled.length).toBeGreaterThan(0)
  expect(settled.every((result) => result.status === "rejected")).toBe(true)
})
