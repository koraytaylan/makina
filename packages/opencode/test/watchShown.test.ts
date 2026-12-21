/**
 * The work of a watch, and of one item's run, on the Now view: what it does while it works, how long
 * a step runs, what stops it and what it could not do. `watchEndShown.test.ts` covers how it ends.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { HttpRequestError } from "@makina/core/httpRequestError.ts"
import type { IntakeStep } from "@makina/core/intakeTypes.ts"
import { requestWatchStop } from "@makina/core/modeControl.ts"
import { actionCommand } from "@makina/core/nowAction.ts"
import { TOO_MANY_REQUESTS } from "@makina/core/test/httpServer.ts"
import {
  cleanUpCommandFixtures,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  PASSING_PROOF_SETTINGS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  deliveredRun,
  fakeSource,
  SHORT_POLL_MS,
  startWatch,
  stopWatch,
  trackerSettings,
  unloadWatch,
} from "./watchHarness.ts"
import { ITEM_SCOPE, view, viewOnce } from "./watchViewHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

/** Longer than a step runs before the view says its age. */
const FIVE_MINUTES = 300_000
const DELIVERY_SETTINGS = `${PASSING_PROOF_SETTINGS}\n[github]\ntoken_env = "GITHUB_TOKEN"\n\n[delivery]\nkind = "pull_request"\nforge = "github"\n`
/** A wait the tracker names, longer than the watch's own poll. */
const RETRY_AFTER_MS = 3_600_000

/** An intake step that holds until the test ends it. */
function heldIntake() {
  const step = Promise.withResolvers<IntakeStep>()
  return { step, port: () => step.promise }
}

/** A repository with a tracker and a watch whose intake step is in flight. */
async function takingWatch(scope = {}) {
  await repository()
  await trackerSettings()
  const held = heldIntake()
  const probe = await startWatch(
    { source: () => Promise.resolve(fakeSource()), intake: held.port },
    scope,
  )
  return { probe, held }
}

test("a watch at a step says it works, names the step and its age, and offers to stop", async () => {
  const { probe, held } = await takingWatch()
  const shown = await viewOnce((candidate) => candidate.watch.text.includes("taking work from"))
  expect(shown.state).toBe("working")
  expect(shown.idle?.headline).toBe("The watch is at work.")
  expect(shown.watch.text).toContain("Watching ")
  expect(shown.watch.text).toContain("taking work from GitHub")
  expect(shown.hint).toBe("Nothing needs you. /makina-stop stops it.")
  expect((await view(FIVE_MINUTES)).watch.text).toContain("for 5m")
  const [stop] = shown.watch.actions ?? []
  expect(stop && actionCommand(stop)).toEqual({ name: "makina-watch", args: "stop" })
  held.step.resolve({ kind: "idle" })
  await unloadWatch(probe)
})

test("the run of one item says which item it implements and not that it watches", async () => {
  const { probe, held } = await takingWatch(ITEM_SCOPE)
  const shown = await viewOnce((candidate) => candidate.watch.text.includes("taking work from"))
  expect(shown.state).toBe("working")
  expect(shown.idle?.headline).toBe("Implementing #7.")
  expect(shown.watch.text.startsWith("Implementing #7 · ")).toBe(true)
  expect(shown.hint).toBe("makina implements #7, then ends. /makina-stop stops it.")
  expect(shown.watch.actions?.[0]?.label).toBe("stop")
  held.step.resolve({ kind: "idle" })
  await unloadWatch(probe)
})

test("a watch asked to stop says it is stopping until it ended", async () => {
  const { probe, held } = await takingWatch()
  await viewOnce((candidate) => candidate.watch.text.includes("taking work from"))
  await requestWatchStop(root)
  const shown = await view()
  expect(shown.watch.text.startsWith("Stopping the watch · ")).toBe(true)
  expect(shown.idle?.headline).toBe("Stopping the watch.")
  expect(shown.watch.actions).toBeUndefined()
  held.step.resolve({ kind: "idle" })
  await stopWatch(probe)
  expect((await view()).blocks).toEqual([])
  expect((await view()).watch).toEqual({ kind: "off", text: "" })
})

test("a failed pass shows what failed until a pass does without it", async () => {
  await repository()
  await trackerSettings()
  const tracker: { refuses: boolean } = { refuses: true }
  const probe = await startWatch({
    source: () => Promise.resolve(fakeSource()),
    intake: () => {
      if (tracker.refuses) {
        return Promise.reject(new Error("the tracker refused the call"))
      }
      return Promise.resolve<IntakeStep>({ kind: "idle" })
    },
    pollMs: () => SHORT_POLL_MS,
  })
  const held = await viewOnce((candidate) => candidate.blocks.length > 0)
  expect(held.state).toBe("needs you")
  expect(held.blocks[0]?.headline).toBe("Watch is held up")
  expect(held.blocks[0]?.sentence).toContain("the tracker refused the call")
  expect(held.blocks[0]?.actions.map((action) => action.kind)).toEqual(["unwatch"])
  tracker.refuses = false
  const healthy = await viewOnce((candidate) => candidate.blocks.length === 0)
  expect(healthy.blocks).toEqual([])
  await stopWatch(probe)
})

test("a tracker's rate limit shows the wait and when the watch tries again", async () => {
  await repository()
  await trackerSettings()
  const probe = await startWatch({
    source: () => Promise.resolve(fakeSource()),
    intake: () =>
      Promise.reject(
        new HttpRequestError("GitHub", "status", "GitHub rate limit reached", {
          status: TOO_MANY_REQUESTS,
          retryAt: Date.now() + RETRY_AFTER_MS,
        }),
      ),
  })
  const shown = await viewOnce((candidate) => candidate.blocks.length > 0)
  expect(shown.blocks[0]?.headline).toBe("Watch waits to retry")
  expect(shown.blocks[0]?.waits).toStartWith("the watch tries again in ")
  expect(shown.state).toBe("watching")
  expect(shown.hint).toStartWith("Nothing is running: the watch tries again in ")
  await stopWatch(probe)
})

test("a request the watch cannot look at shows why and when it tries again", async () => {
  await repository(DELIVERY_SETTINGS)
  await deliveredRun("review")
  const probe = await startWatch({
    start: () =>
      Promise.resolve({
        retryAt: Date.now() + RETRY_AFTER_MS,
        lookFailed: "refused: the forge asked us to wait",
        result: { content: "the framed refusal" },
        settled: Promise.resolve("unfinished" as const),
      }),
  })
  const shown = await viewOnce((candidate) =>
    candidate.blocks.some(({ id }) => id === "watch:trouble"),
  )
  const block = shown.blocks.find((entry) => entry.id === "watch:trouble")
  expect(block?.headline).toBe("Watch waits to retry")
  expect(block?.sentence).toContain("the forge asked us to wait")
  await stopWatch(probe)
})

test("settings the watch cannot read show as what holds it up", async () => {
  await repository()
  await trackerSettings()
  await writeFile(join(root, ".makina/factory.toml"), "[source\n")
  const probe = await startWatch()
  const shown = await viewOnce((candidate) =>
    candidate.blocks.some(({ id }) => id === "watch:trouble"),
  )
  const block = shown.blocks.find((entry) => entry.id === "watch:trouble")
  expect(block?.sentence).toContain("factory settings cannot be read")
  await stopWatch(probe)
})
