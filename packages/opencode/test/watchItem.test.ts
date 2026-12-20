/**
 * A watch scoped to one tracker item (`/makina-implement <item>` with a tracker as the source): it
 * takes only that item, runs only that item's plans, and ends once the item is closed, blocked,
 * waiting for a person or left with work no plan can start.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { cp } from "node:fs/promises"
import { join } from "node:path"
import { APPROVE_COMMAND_NAME } from "@makina/core/commandText.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { saveIntakeRecord } from "@makina/core/intakeRecord.ts"
import { itemDigest } from "@makina/core/intakeText.ts"
import type { IntakeStep } from "@makina/core/intakeTypes.ts"
import { PlanReadError } from "@makina/core/pluginAdmission.ts"
import type { RunEnding } from "@makina/core/pluginContract.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { trackerTarget } from "@makina/core/workSource.ts"
import { RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  deliveredRun,
  fakeSource,
  HOLD_MS,
  ITEM,
  OTHER_TRACKER,
  SHORT_POLL_MS,
  startedRun,
  startWatch,
  trackerSettings,
  WATCH_POLLS,
  watchRecord,
} from "./watchHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

/** The plan of another item, which a run scoped to ITEM never starts. */
const OTHER_SLUG = "0002-other"
/** The item the run is scoped to, and the words its notices begin with. */
const NAME = `Makina implementation of #${ITEM.key}`
const ITEM_SCOPE = { item: ITEM.key, tracker: fakeSource().target.tracker }

/** An intake record that took ITEM and published `plans`. */
async function takenItem(plans: string[]): Promise<void> {
  await saveIntakeRecord(root, {
    ...fakeSource().target,
    key: ITEM.key,
    url: ITEM.url,
    title: ITEM.title,
    digest: itemDigest({ title: ITEM.title, body: ITEM.body }),
    state: "approved",
    attempts: 1,
    branch: "plans/widget",
    plans,
  })
}

/** Publish a second plan that no intake record names. */
async function publishOtherPlan(): Promise<void> {
  await cp(join(root, `docs/plans/${RESULT_SLUG}`), join(root, `docs/plans/${OTHER_SLUG}`), {
    recursive: true,
  })
  await commitAll(root, "docs: another item's plan")
}

/** The outcome the run ended with, once it ended; a run that never ends fails the test's own expectation. */
async function ending(probe: Awaited<ReturnType<typeof startWatch>>): Promise<string> {
  await pollUntil(() => probe.outcomes.length > 0, WATCH_POLLS)
  await probe.lifetime.settled()
  return probe.outcomes.at(-1) ?? "the run never ended"
}

test("a run scoped to an item asks intake for that item alone and starts only its plans, then ends when the item closes", async () => {
  await repository()
  await trackerSettings()
  await publishOtherPlan()
  await takenItem([RESULT_SLUG])
  const probe = await startWatch(
    {
      source: () => Promise.resolve(fakeSource()),
      intake: () =>
        Promise.resolve<IntakeStep>({ kind: "closed", item: ITEM, plans: [RESULT_SLUG] }),
    },
    ITEM_SCOPE,
  )
  expect(await ending(probe)).toContain(`${NAME} finished`)
  expect(probe.starts).toEqual([RESULT_SLUG])
  expect(probe.intakes.every((inputs) => inputs.only === ITEM.key)).toBe(true)
  expect(await watchRecord()).toBeUndefined()
})

test("a run scoped to an item whose reading waits for a person says how to go on and ends", async () => {
  await repository()
  await trackerSettings()
  const probe = await startWatch(
    {
      source: () => Promise.resolve(fakeSource()),
      intake: () =>
        Promise.resolve<IntakeStep>({
          kind: "awaiting-approval",
          item: ITEM,
          branch: "plans/widget",
          cause: "the approval was refused",
        }),
    },
    ITEM_SCOPE,
  )
  const text = await ending(probe)
  expect(text).toContain("read it and waits for a person")
  expect(text).toContain(`/${APPROVE_COMMAND_NAME} plans/widget`)
  expect(text).toContain(`/makina-implement ${ITEM.key}`)
  expect(text).toContain("Approval in code was refused: the approval was refused.")
  expect(await watchRecord()).toBeUndefined()
})

test("a scoped item with an unreadable plan waits for admission to recover", async () => {
  await repository()
  await trackerSettings()
  await takenItem([RESULT_SLUG])
  let readable = false
  const cause = "could not read result packet (permission denied)"
  const probe = await startWatch(
    {
      start: () => {
        if (!readable) {
          return Promise.reject(new Error("refused", { cause: new PlanReadError(cause) }))
        }
        return startedRun("started", Promise.resolve("landed"))
      },
      source: () => Promise.resolve(fakeSource()),
      intake: () => {
        const item = { item: ITEM, plans: [RESULT_SLUG] }
        if (readable) {
          return Promise.resolve({ kind: "closed", ...item })
        }
        return Promise.resolve({ kind: "in-progress", ...item })
      },
      pollMs: () => {
        readable = true
        return SHORT_POLL_MS
      },
    },
    ITEM_SCOPE,
  )
  expect(await ending(probe)).toContain(`${NAME} finished`)
  expect(probe.starts).toEqual([RESULT_SLUG, RESULT_SLUG])
  expect(probe.notices).toContainEqual(expect.stringContaining(cause))
})

test("a run scoped to an item ends as blocked, or with work left, naming what to do", async () => {
  await repository()
  await trackerSettings()
  const blocked = await startWatch(
    {
      source: () => Promise.resolve(fakeSource()),
      intake: () =>
        Promise.resolve<IntakeStep>({ kind: "blocked", item: ITEM, cause: "its text is too long" }),
    },
    ITEM_SCOPE,
  )
  expect(await ending(blocked)).toContain(
    `it is blocked: its text is too long. /makina-implement ${ITEM.key} asks for it again.`,
  )
  const left = await startWatch(
    {
      source: () => Promise.resolve(fakeSource()),
      intake: () =>
        Promise.resolve<IntakeStep>({ kind: "in-progress", item: ITEM, plans: [RESULT_SLUG] }),
    },
    ITEM_SCOPE,
  )
  const text = await ending(left)
  expect(text).toContain(`its plans (${RESULT_SLUG}) are not all complete`)
  expect(text).toContain(`/makina-implement ${ITEM.key} again`)
})

test("a run scoped to an item that intake finds nothing for ends instead of polling", async () => {
  await repository()
  await trackerSettings()
  const probe = await startWatch(
    { source: () => Promise.resolve(fakeSource()), pollMs: () => SHORT_POLL_MS },
    ITEM_SCOPE,
  )
  expect(await ending(probe)).toContain(
    `found nothing to do for item ${ITEM.key} under the current tracker settings.`,
  )
  const reads = probe.intakes.length
  await new Promise((resolve) => setTimeout(resolve, HOLD_MS))
  expect(probe.intakes).toHaveLength(reads)
})

test("a run scoped to an item answers the request of its own plan and only looks at another plan's", async () => {
  await repository()
  await trackerSettings()
  await publishOtherPlan()
  await takenItem([RESULT_SLUG])
  await deliveredRun("review")
  await deliveredRun("review", 0, OTHER_SLUG)
  const looks: [string, boolean | undefined][] = []
  const probe = await startWatch(
    {
      source: () => Promise.resolve(fakeSource()),
      start: (slug, _signal, lookOnly) => {
        looks.push([slug, lookOnly])
        return Promise.resolve({
          result: { content: `nothing to run: plan ${slug} is in review` },
          settled: Promise.resolve<RunEnding>("unfinished"),
        })
      },
    },
    ITEM_SCOPE,
  )
  expect(await ending(probe)).toContain("found nothing to do")
  expect(looks).toEqual([
    [RESULT_SLUG, false],
    [OTHER_SLUG, true],
  ])
})

test("a run scoped to an item ends with one notice once the settings name no tracker", async () => {
  await repository()
  const probe = await startWatch({ pollMs: () => SHORT_POLL_MS }, ITEM_SCOPE)
  expect(await ending(probe)).toBe(
    `${NAME} ended: the settings no longer name a tracker as the source of work, so item ${ITEM.key} can be neither continued nor closed. Name the tracker in [source] again, then run /makina-implement ${ITEM.key} again.`,
  )
  expect(probe.outcomes).toHaveLength(1)
  expect(probe.waits).toBe(0)
  expect(probe.starts).toEqual([])
  expect(probe.intakes).toEqual([])
  expect(await watchRecord()).toBeUndefined()
})

test("a scoped run is recorded with its item while it works, so a reload resumes it scoped", async () => {
  await repository()
  await trackerSettings()
  const probe = await startWatch(
    {
      source: () => Promise.resolve(fakeSource()),
      intake: (inputs) =>
        new Promise<IntakeStep>((_resolve, reject) => {
          inputs.signal.addEventListener("abort", () => reject(new Error("stopped")), {
            once: true,
          })
        }),
    },
    ITEM_SCOPE,
  )
  expect(await pollUntil(() => probe.intakes.length > 0, WATCH_POLLS)).toBe(true)
  expect(await watchRecord()).toMatchObject(ITEM_SCOPE)
  probe.lifetime.end()
  await probe.lifetime.settled()
  expect(await watchRecord()).toMatchObject(ITEM_SCOPE)
})

test.each(["repository settings", "origin"] as const)(
  "a scoped item run ends before starting a plan or taking the same issue number after %s retargets its tracker",
  async (changed) => {
    await repository()
    if (changed === "origin") {
      await trackerSettings(null)
      await gitOk(root, ["remote", "add", "origin", `https://github.com/${OTHER_TRACKER}.git`])
    } else {
      await trackerSettings(OTHER_TRACKER)
    }
    const otherSource = {
      ...fakeSource(),
      target: trackerTarget("github", "https://api.github.com", OTHER_TRACKER),
    }
    const probe = await startWatch({ source: () => Promise.resolve(otherSource) }, ITEM_SCOPE)
    expect(await ending(probe)).toContain(
      "ended: the configured tracker differs from the tracker it started with",
    )
    expect(probe.starts).toEqual([])
    expect(probe.sourceReads).toBe(0)
    expect(probe.intakes).toEqual([])
    expect(await watchRecord()).toBeUndefined()
  },
)
