/**
 * Auto mode waits for the startup auto-resume pass and for a run already under way instead of
 * starting that plan itself, being refused, and reporting itself finished while the run goes on.
 */

import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import {
  awaitUnderwayRun,
  heldPlanReasons,
  nothingToImplementText,
  underwayPlans,
} from "@makina/core/autoModeUnderway.ts"
import { backgroundRunKey } from "@makina/core/backgroundRun.ts"
import { loadDashboardPlans } from "@makina/core/dashboard.ts"
import type { RunEnding } from "@makina/core/pluginContract.ts"
import { type Notifier, notifier } from "@makina/core/sessionActivity.ts"
import { trackAutoResumePass, trackRunEnding } from "@makina/core/supervisedRuns.ts"
import { useDashboardFixtures, withDashboardState } from "@makina/core/test/dashboardFixtures.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { linkedCheckout } from "@makina/core/test/hostConfigurationFixture.ts"
import { pollUntil, settled, within } from "@makina/core/test/timing.ts"
import {
  cleanUpCommandFixtures,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

const SLUG = "0001-result"
const scratch = scratchDirectories("makina-auto-underway-")

/** A notifier that records its notices. */
function recordingNotifier(): { notify: Notifier; notices: string[] } {
  const notices: string[] = []
  const record = (text: string): Promise<void> => {
    notices.push(text)
    return Promise.resolve()
  }
  return { notify: { report: record, notice: record, progress: record, outcome: record }, notices }
}

/** Polls a background notice may take to arrive. */
const NOTICE_POLLS = { attempts: 200, intervalMs: 10 }
/** Time a wait that should hold is given to settle by mistake. */
const HOLD_MS = 100
/** Auto mode as the waiting mode, whose wait nothing ends early, telling `notify`. */
function autoMode(notify: Notifier) {
  return {
    name: "Makina auto mode",
    log: () => undefined,
    notify,
    signal: new AbortController().signal,
  }
}

test("a startup pass in a linked worktree holds its own repository and leaves another free", async () => {
  await repository()
  const linked = await linkedCheckout()
  const pass = Promise.withResolvers<void>()
  trackAutoResumePass(pass.promise, join(linked.checkout, "src"))
  const own = recordingNotifier()
  const other = recordingNotifier()
  const held = awaitUnderwayRun(linked.root, new Set(), autoMode(own.notify))
  try {
    expect(await pollUntil(() => own.notices.length > 0, NOTICE_POLLS)).toBe(true)
    const free = awaitUnderwayRun(root, new Set(), autoMode(other.notify))
    expect(await within(free, "unrelated repository")).toBeUndefined()
    expect(other.notices).toEqual([])
    expect(await settled(held, HOLD_MS)).toBe(false)
  } finally {
    pass.resolve()
    await within(held, "startup in a linked worktree")
  }
})

test.each(["pass", "mode", "unscoped"])(
  "selection waits for startup when repository identity is unknown (%s)",
  async (unknown) => {
    await repository()
    const loop = join(root, "loop")
    await symlink(loop, loop)
    let directory: string | undefined = root
    let selection = root
    if (unknown === "pass") {
      directory = loop
    } else if (unknown === "mode") {
      selection = loop
    } else {
      directory = undefined
    }
    const pass = Promise.withResolvers<void>()
    trackAutoResumePass(pass.promise, directory)
    const { notify, notices } = recordingNotifier()
    let reads = 0
    const waited = awaitUnderwayRun(selection, new Set(), autoMode(notify), () => {
      reads += 1
      return Promise.resolve([])
    })
    try {
      expect(await pollUntil(() => notices.length > 0, NOTICE_POLLS)).toBe(true)
      expect(notices).toEqual([
        "Makina auto mode: waiting for the check of interrupted runs to finish.",
      ])
      expect(reads).toBe(0)
    } finally {
      pass.resolve()
      await within(waited, "startup with unknown repository")
    }
    expect(reads).toBe(1)
  },
)

test("auto mode waits for the startup pass, then for the repair it adopted, and visits that plan once", async () => {
  await repository()
  const pass = Promise.withResolvers<void>()
  trackAutoResumePass(pass.promise, root)
  const { notify, notices } = recordingNotifier()
  const visited = new Set<string>()
  const waited = awaitUnderwayRun(root, visited, autoMode(notify))
  expect(await settled(waited, HOLD_MS)).toBe(false)
  expect(notices).toEqual([
    "Makina auto mode: waiting for the check of interrupted runs to finish.",
  ])
  // The pass adopts the failed run for automatic repair before it settles.
  const repair = Promise.withResolvers<RunEnding>()
  trackRunEnding(backgroundRunKey(root, SLUG), repair.promise)
  pass.resolve()
  const announced = `Makina auto mode: ${SLUG} is already under way; waiting for it to settle.`
  expect(await pollUntil(() => notices.includes(announced), NOTICE_POLLS)).toBe(true)
  expect(await settled(waited, HOLD_MS)).toBe(false)
  repair.resolve("unfinished")
  expect(await waited).toEqual({ slug: SLUG, ending: "unfinished" })
  expect(visited.has(SLUG)).toBe(true)
  expect(await awaitUnderwayRun(root, visited, autoMode(notify))).toBeUndefined()
})

test("a settled run is no longer under way, and nothing is waited for when none runs", async () => {
  await repository()
  const ending = Promise.resolve<RunEnding>("landed")
  trackRunEnding(backgroundRunKey(root, SLUG), ending)
  await ending
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  expect(await underwayPlans(root)).toEqual([])
  const { notify, notices } = recordingNotifier()
  expect(await awaitUnderwayRun(root, new Set(), autoMode(notify))).toBeUndefined()
  expect(notices).toEqual([])
})

test("a halted run under way is answered as halted", async () => {
  await repository()
  const halted = Promise.withResolvers<RunEnding>()
  trackRunEnding(backgroundRunKey(root, SLUG), halted.promise)
  const { notify, notices } = recordingNotifier()
  const waited = awaitUnderwayRun(root, new Set(), autoMode(notify))
  expect(await pollUntil(() => notices.length > 0, NOTICE_POLLS)).toBe(true)
  halted.resolve("halted")
  expect(await waited).toEqual({
    slug: SLUG,
    ending: "halted",
  })
})

test("stopping during a plan scan announces and counts no new wait", async () => {
  await repository()
  const stop = new AbortController()
  const run = Promise.withResolvers<RunEnding>()
  const { notify, notices } = recordingNotifier()
  const visited = new Set<string>()
  trackRunEnding(backgroundRunKey(root, SLUG), run.promise)
  try {
    const result = await awaitUnderwayRun(
      root,
      visited,
      { ...autoMode(notify), signal: stop.signal },
      async () => {
        const plans = await loadDashboardPlans(root, "schedule")
        stop.abort()
        return plans
      },
    )
    expect(result).toBeUndefined()
    expect(visited.size).toBe(0)
    expect(notices).toEqual([])
  } finally {
    run.resolve("landed")
  }
})

test("stopping a mode cancels its pending wait notice and leaves the other run alone", async () => {
  await repository()
  const stop = new AbortController()
  const run = Promise.withResolvers<RunEnding>()
  const delivery = Promise.withResolvers<void>()
  const started = Promise.withResolvers<AbortSignal | undefined>()
  trackRunEnding(backgroundRunKey(root, SLUG), run.promise)
  const notify = notifier(
    {
      synthetic: (_input, options) => {
        started.resolve(options?.signal)
        return delivery.promise
      },
      prompt: () => Promise.reject(new Error("unexpected prompt")),
    },
    "parent",
  )
  const waiting = awaitUnderwayRun(root, undefined, { ...autoMode(notify), signal: stop.signal })
  try {
    const signal = await within(started.promise, "wait notice")
    stop.abort()
    expect(signal?.aborted).toBe(true)
    expect(await within(waiting, "mode stop")).toBeUndefined()
    expect(await underwayPlans(root)).toEqual([expect.objectContaining({ slug: SLUG })])
  } finally {
    delivery.resolve()
    run.resolve("landed")
    await within(waiting, "mode cleanup")
  }
})

test("a stopped mode ends its wait for the startup pass and for a run under way at once, leaving the run alone", async () => {
  await repository()
  const pass = Promise.withResolvers<void>()
  trackAutoResumePass(pass.promise, root)
  const { notify, notices } = recordingNotifier()
  const stop = new AbortController()
  const watch = { name: "Makina watch", log: () => undefined, notify, signal: stop.signal }
  const waitingForPass = awaitUnderwayRun(root, new Set(), watch)
  expect(await pollUntil(() => notices.length > 0, NOTICE_POLLS)).toBe(true)
  expect(notices).toEqual(["Makina watch: waiting for the check of interrupted runs to finish."])
  stop.abort()
  expect(await waitingForPass).toBeUndefined()
  pass.resolve()

  const run = Promise.withResolvers<RunEnding>()
  trackRunEnding(backgroundRunKey(root, SLUG), run.promise)
  const again = new AbortController()
  const visited = new Set<string>()
  const waitingForRun = awaitUnderwayRun(root, visited, { ...watch, signal: again.signal })
  const announced = `Makina watch: ${SLUG} is already under way; waiting for it to settle.`
  expect(await pollUntil(() => notices.includes(announced), NOTICE_POLLS)).toBe(true)
  again.abort()
  expect(await waitingForRun).toBeUndefined()
  expect(visited.has(SLUG)).toBe(true)
  expect(await underwayPlans(root)).toEqual([expect.objectContaining({ slug: SLUG })])
  run.resolve("landed")
})

/** Write a published plan that depends on `dependency`. */
async function writeChainedPlan(checkout: string, slug: string, dependency: string): Promise<void> {
  const directory = join(checkout, "docs", "plans", slug)
  await mkdir(join(directory, "tasks"), { recursive: true })
  await writeFile(
    join(directory, "PLAN.md"),
    `---\nobjective: Follow ${dependency}\ndepends_on: [${dependency}]\nstatus: todo\n---\n# Plan\n`,
  )
  await writeFile(join(directory, "STATUS.md"), "---\nstatus: todo\n---\nNot started\n")
}

test("a bare implement that starts nothing names a plan another session is repairing", () =>
  withDashboardState(scratch, "fixture", async ({ root: fixtureRoot, stateBase }) => {
    const runDir = await useDashboardFixtures(fixtureRoot, stateBase)
    await rm(join(runDir, "run.lock"))
    const path = join(runDir, "state.json")
    const checkpoint = await Bun.file(path).json()
    checkpoint.phase = "failed"
    await writeFile(path, JSON.stringify(checkpoint))
    // A live process holds the repair's lock, and no run ending is tracked here: another session repairs it.
    await writeFile(join(runDir, "self-repair.lock"), JSON.stringify({ pid: process.pid }))
    // A chain of two plans waits behind it, which the refusal names in one clause.
    await writeChainedPlan(fixtureRoot, "0002-next", "0001-add-widget")
    await writeChainedPlan(fixtureRoot, "0003-last", "0002-next")
    const repairing = (await loadDashboardPlans(fixtureRoot)).find(
      (plan) => plan.execution === "repairing",
    )
    expect(repairing).toBeDefined()
    const reason = `${repairing?.slug} is being repaired by another makina session`
    expect(await heldPlanReasons(fixtureRoot)).toEqual([
      reason,
      "2 plans wait on unfinished dependencies (0002-next, 0003-last)",
    ])
    expect(nothingToImplementText([reason])).toBe(
      `No plan can be started now, so nothing was started: ${reason}.`,
    )
  }))

test("with no plan held, the bare implement keeps its plain refusal", () => {
  expect(nothingToImplementText([])).toBe(
    "No unfinished plan is waiting to be implemented; nothing was started.",
  )
})
