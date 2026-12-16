/**
 * The watch's passes: one action per pass, every plan attempted once, a wait whose reason is said
 * once, and a failure that is waited out with the poll delay, never retried in a tight loop.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { cp, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import type { IntakeStep } from "@makina/core/intakeTypes.ts"
import { plansDirPath } from "@makina/core/planPaths.ts"
import type { RunEnding } from "@makina/core/pluginContract.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { watchStatusText } from "@makina/core/watchStatus.ts"
import { RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  fakeSource,
  ITEM,
  refusedStart,
  SHORT_POLL_MS,
  said,
  startedRun,
  startWatch,
  stopWatch,
  WATCH_POLLS,
  WATCH_SESSION,
  watchRecord,
} from "./watchHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

/** The second plan a test approves while the watch waits. */
const SECOND_SLUG = "0002-second"
/** Passes a test lets the watch make, each ending in a wait, before it checks what none of them may do. */
const RETRY_PASSES = 3
/** Intake steps a test lets pass: past the four it scripts, so the idle after them is seen. */
const INTAKE_PASSES = 6
/** The wait of a watch whose source is the plan records and that has no plan left. */
const IDLE_WAIT =
  "Makina watch: nothing to do: no plan is waiting to be implemented; it looks again every 60 s."

test("a watch implements the waiting plan once, then waits with one notice and no further pass", async () => {
  await repository()
  const probe = await startWatch()
  expect(await said(probe, IDLE_WAIT)).toBe(true)
  expect(probe.starts).toEqual([RESULT_SLUG])
  expect(probe.notices).toEqual([`Makina watch: implementing ${RESULT_SLUG}.`, IDLE_WAIT])
  // The plan that landed in name only is still offered, yet a plan is attempted once per watch.
  // In its wait of a poll interval no test outlasts, the watch makes no further pass until it is stopped.
  expect(await pollUntil(() => probe.waits === 1, WATCH_POLLS)).toBe(true)
  expect(probe.sourceReads).toBe(1)
  expect(probe.starts).toEqual([RESULT_SLUG])
  expect(await stopWatch(probe)).toBe(
    "Makina watch stopped after 1 plan attempted; it will not resume. When stopped: nothing to do: no plan is waiting to be implemented. /makina-watch starts it again.",
  )
  expect(await watchRecord()).toBeUndefined()
})

test("a refused start is reported once and never retried by the same watch", async () => {
  await repository()
  const probe = await startWatch({
    start: () => refusedStart("refused: the plan is not ready"),
    pollMs: () => SHORT_POLL_MS,
  })
  // Several passes, each of which still offers the refused plan.
  expect(await pollUntil(() => probe.waits >= RETRY_PASSES, WATCH_POLLS)).toBe(true)
  expect(probe.notices).not.toContain(IDLE_WAIT)
  const status = await watchStatusText(root, WATCH_SESSION)
  expect(status).toContain(`Last: could not start ${RESULT_SLUG}`)
  expect(status).toContain("the plan is not ready")
  expect(status).toContain(`/${IMPLEMENT_COMMAND_NAME} ${RESULT_SLUG}`)
  expect(await watchStatusText(root, WATCH_SESSION, "model")).not.toContain("the plan is not ready")
  expect(
    probe.notices.filter(
      (text) =>
        text === `Makina watch could not start ${RESULT_SLUG}: refused: the plan is not ready`,
    ),
  ).toHaveLength(1)
  expect(probe.starts).toEqual([RESULT_SLUG])
  await stopWatch(probe)
})

test("a failed start stays actionable while its item waits for the plan", async () => {
  await repository()
  const probe = await startWatch({
    start: () => Promise.reject(new Error("the base branch moved")),
    source: () => Promise.resolve(fakeSource()),
    intake: () => Promise.resolve({ kind: "in-progress", item: ITEM, plans: [RESULT_SLUG] }),
  })
  try {
    expect(await pollUntil(() => probe.waits === 1, WATCH_POLLS)).toBe(true)
    const status = await watchStatusText(root, WATCH_SESSION)
    expect(status).toContain("the base branch moved")
    expect(status).toContain(`/${IMPLEMENT_COMMAND_NAME} ${RESULT_SLUG}`)
    expect(probe.starts).toEqual([RESULT_SLUG])
  } finally {
    await stopWatch(probe)
  }
})

test("a plan approved while the watch waits is implemented on the next pass", async () => {
  await repository()
  const probe = await startWatch({ pollMs: () => SHORT_POLL_MS })
  expect(await pollUntil(() => probe.sourceReads >= 2, WATCH_POLLS)).toBe(true)
  const waits = probe.notices.filter((text) => text.includes("nothing to do"))
  expect(waits).toHaveLength(1)
  await cp(join(root, `docs/plans/${RESULT_SLUG}`), join(root, `docs/plans/${SECOND_SLUG}`), {
    recursive: true,
  })
  await commitAll(root, "docs: approve a second plan")
  expect(await pollUntil(() => probe.starts.includes(SECOND_SLUG), WATCH_POLLS)).toBe(true)
  expect(probe.starts).toEqual([RESULT_SLUG, SECOND_SLUG])
  // After it ran, the same wait is said again: the watch did something in between.
  expect(
    await pollUntil(
      () => probe.notices.filter((text) => text.includes("nothing to do")).length === 2,
      WATCH_POLLS,
    ),
  ).toBe(true)
  await stopWatch(probe)
})

test("an unreadable published plan directory makes the watch wait before looking at the tracker", async () => {
  await repository()
  const plans = plansDirPath(root)
  await rename(plans, `${plans}-saved`)
  await writeFile(plans, "a regular file in place of the plans directory")
  const probe = await startWatch()
  try {
    expect(await pollUntil(() => probe.waits === 1, WATCH_POLLS)).toBe(true)
    expect(probe.notices).toEqual([
      expect.stringContaining(
        "could not read the plans: published plans unreadable: a state path is not a directory",
      ),
    ])
    expect(probe.starts).toEqual([])
    expect(probe.intakes).toEqual([])
    expect(probe.sourceReads).toBe(0)
  } finally {
    await stopWatch(probe)
  }
})

test("a failing tracker is said once and waited out with the poll delay, never read in a tight loop", async () => {
  await repository()
  const probe = await startWatch({
    start: () => refusedStart("refused: not this time"),
    source: () => Promise.reject(new Error("refused: GITHUB_TOKEN is not set")),
  })
  const wait =
    "Makina watch: could not reach the work source: refused: GITHUB_TOKEN is not set; it looks again every 60 s."
  expect(await said(probe, wait)).toBe(true)
  expect(await pollUntil(() => probe.waits === 1, WATCH_POLLS)).toBe(true)
  expect(probe.sourceReads).toBe(1)
  expect(probe.notices.filter((text) => text === wait)).toHaveLength(1)
  await stopWatch(probe)
})

test("a repeated wait is said once, and a changed reason is said again", async () => {
  await repository()
  const steps: IntakeStep[] = [
    { kind: "idle" },
    { kind: "idle" },
    { kind: "awaiting-approval", item: ITEM, branch: "planning/0002-widget" },
    { kind: "awaiting-approval", item: ITEM, branch: "planning/0002-widget" },
  ]
  const probe = await startWatch({
    start: () => refusedStart("refused: not this time"),
    source: () => Promise.resolve(fakeSource()),
    pollMs: () => SHORT_POLL_MS,
    intake: () => Promise.resolve(steps.shift() ?? { kind: "idle" }),
  })
  expect(await pollUntil(() => probe.intakes.length >= INTAKE_PASSES, WATCH_POLLS)).toBe(true)
  await stopWatch(probe)
  const waits = probe.notices.filter((text) => text.includes("it looks again"))
  expect(waits).toEqual([
    expect.stringContaining(`/${IMPLEMENT_COMMAND_NAME} ${RESULT_SLUG}`),
    'Makina watch: waiting for a person to approve planning/0002-widget, read from GitHub item 7 "Add a widget", with /makina-approve; it looks again every 60 s.',
    expect.stringContaining(`/${IMPLEMENT_COMMAND_NAME} ${RESULT_SLUG}`),
  ])
})

test("a failed close yields the next intake pass to other work before retries take priority again", async () => {
  await repository()
  const cause = "private tracker text"
  const refused: IntakeStep = {
    kind: "in-progress",
    item: ITEM,
    plans: [SECOND_SLUG],
    cause,
  }
  const steps: IntakeStep[] = [
    refused,
    { kind: "blocked", item: { ...ITEM, key: "8" }, cause: "already done" },
  ]
  const probe = await startWatch({
    start: () => refusedStart("refused: not this time"),
    source: () => Promise.resolve(fakeSource()),
    pollMs: () => SHORT_POLL_MS,
    intake: () => Promise.resolve(steps.shift() ?? refused),
  })
  try {
    expect(await pollUntil(() => probe.intakes.length >= RETRY_PASSES, WATCH_POLLS)).toBe(true)
    const model = await watchStatusText(root, WATCH_SESSION, "model")
    expect(model).toContain("waiting to retry closing GitHub item 7")
    expect(model).not.toContain(cause)
    expect(model).not.toContain(ITEM.title)
    expect(probe.intakes.slice(0, RETRY_PASSES).map((input) => input.retryClose)).toEqual([
      "last",
      "last",
      "first",
    ])
  } finally {
    await stopWatch(probe)
  }
})

test("a status a model reads names a tracker item by its key, and a person's status adds its title", async () => {
  await repository()
  const steps: IntakeStep[] = [
    { kind: "planned", item: ITEM, branch: "planning/0002-widget", plans: [SECOND_SLUG] },
    { kind: "awaiting-approval", item: ITEM, branch: "planning/0002-widget" },
  ]
  const probe = await startWatch({
    start: () => refusedStart("refused: not this time"),
    source: () => Promise.resolve(fakeSource()),
    intake: () => Promise.resolve(steps.shift() ?? { kind: "idle" }),
  })
  expect(
    await pollUntil(() => probe.notices.some((text) => text.includes("to approve")), WATCH_POLLS),
  ).toBe(true)
  const waiting = "waiting for a person to approve planning/0002-widget, read from GitHub item 7"
  const person = await watchStatusText(root, WATCH_SESSION)
  expect(person).toContain(
    `Last: read and approved GitHub item 7 "Add a widget". Now: ${waiting} "Add a widget", with /makina-approve.`,
  )
  const model = await watchStatusText(root, WATCH_SESSION, "model")
  expect(model).toContain(
    `Last: read and approved GitHub item 7. Now: ${waiting}, with /makina-approve.`,
  )
  expect(model).not.toContain(ITEM.title)
  await stopWatch(probe)
})

test("settings that stop parsing make the watch wait, and it carries on once they are fixed", async () => {
  await repository()
  const settings = join(root, ".makina/factory.toml")
  const good = await Bun.file(settings).text()
  await writeFile(settings, "base_branch = [\n")
  const probe = await startWatch({ pollMs: () => SHORT_POLL_MS })
  expect(
    await pollUntil(
      () => probe.notices.some((text) => text.includes("the factory settings cannot be read")),
      WATCH_POLLS,
    ),
  ).toBe(true)
  expect(await pollUntil(() => probe.waits >= RETRY_PASSES, WATCH_POLLS)).toBe(true)
  expect(probe.starts).toEqual([])
  expect(probe.sourceReads).toBe(0)
  expect(probe.notices.filter((text) => text.includes("cannot be read"))).toHaveLength(1)
  await writeFile(settings, good)
  expect(await pollUntil(() => probe.starts.includes(RESULT_SLUG), WATCH_POLLS)).toBe(true)
  await stopWatch(probe)
})

test("a run the provider halted ends the watch and turns it off", async () => {
  await repository()
  const probe = await startWatch({
    start: () => startedRun("started", Promise.resolve<RunEnding>("halted")),
  })
  expect(await pollUntil(() => probe.outcomes.length > 0, WATCH_POLLS)).toBe(true)
  await probe.lifetime.settled()
  expect(probe.outcomes).toEqual([
    `Makina watch ended: the provider rejected the automatic repair of ${RESULT_SLUG} permanently (for example an exhausted credit balance), so every other plan would fail the same way. Resolve the provider problem, then run /makina-watch or /makina-implement again.`,
  ])
  expect(probe.sourceReads).toBe(0)
  expect(await watchRecord()).toBeUndefined()
})

test("a watch that fails outside a step ends as failed, says why and is turned off", async () => {
  await repository()
  const probe = await startWatch({
    pollMs: () => {
      throw new Error("no clock")
    },
  })
  expect(await pollUntil(() => probe.outcomes.length > 0, WATCH_POLLS)).toBe(true)
  await probe.lifetime.settled()
  expect(probe.outcomes).toEqual([
    "Makina watch ended on an unexpected failure: no clock. It is off; /makina-watch starts it again. When it failed: nothing to do: no plan is waiting to be implemented.",
  ])
  expect(probe.logs).toContain("Makina watch ended on an unexpected failure: no clock")
  // A watch that cannot run is not kept for the next load.
  expect(await watchRecord()).toBeUndefined()
})
