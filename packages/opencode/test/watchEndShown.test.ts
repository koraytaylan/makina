/**
 * How a watch, and the run of one item, that ended without what it was asked stays on the Now view:
 * what happened and how to start it again.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import type { IntakeStep } from "@makina/core/intakeTypes.ts"
import { writeWatchRecord } from "@makina/core/modeControl.ts"
import { actionCommand } from "@makina/core/nowAction.ts"
import type { RunEnding } from "@makina/core/pluginContract.ts"
import { PluginLifetime } from "@makina/core/pluginLifetime.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { resumeWatchAtLoad } from "@makina/core/watchResume.ts"
import type { WatchPorts } from "@makina/core/watchSession.ts"
import {
  cleanUpCommandFixtures,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  fakeSource,
  ITEM,
  OTHER_TRACKER,
  SHORT_POLL_MS,
  STARTED_AT,
  startedRun,
  startWatch,
  stopWatch,
  trackerSettings,
  WATCH_POLLS,
  WATCH_SESSION,
} from "./watchHarness.ts"
import { cardActions, ITEM_SCOPE, view } from "./watchViewHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

test("a run of an item that ends with nothing done stays on the view with how to run it again", async () => {
  await repository()
  await trackerSettings()
  const probe = await startWatch({ source: () => Promise.resolve(fakeSource()) }, ITEM_SCOPE)
  await pollUntil(() => probe.outcomes.length > 0, WATCH_POLLS)
  await probe.lifetime.settled()
  const shown = await view()
  expect(shown.state).toBe("needs you")
  expect(shown.blocks[0]?.sentence).toContain("#7")
  const [run] = cardActions(shown)
  expect(run && actionCommand(run)).toEqual({ name: "makina-implement", args: "7" })
  expect(shown.blocks[0]?.actions.map((action) => action.kind)).toContain("dismiss")
})

/** Each other way a watch or an item's run ends without what it was asked, and what the view says of it. */
const ENDINGS: readonly {
  ending: string
  ports: Partial<WatchPorts>
  scope: Parameters<typeof startWatch>[1]
  says: string
  again: { name: string; args: string }
}[] = [
  {
    ending: "a run the provider halted",
    ports: { start: () => startedRun("started", Promise.resolve<RunEnding>("halted")) },
    scope: {},
    says: "Resolve the provider problem, then run /makina-watch again.",
    again: { name: "makina-watch", args: "" },
  },
  {
    ending: "an unexpected failure",
    ports: {
      pollMs: () => {
        throw new Error("no clock")
      },
    },
    scope: {},
    says: "It ended on an unexpected failure: no clock",
    again: { name: "makina-watch", args: "" },
  },
  {
    ending: "a blocked item",
    ports: {
      source: () => Promise.resolve(fakeSource()),
      intake: () => Promise.resolve<IntakeStep>({ kind: "blocked", item: ITEM, cause: "too long" }),
    },
    scope: ITEM_SCOPE,
    says: "it is blocked: too long",
    again: { name: "makina-implement", args: "7" },
  },
  {
    ending: "an item that waits for approval",
    ports: {
      source: () => Promise.resolve(fakeSource()),
      intake: () =>
        Promise.resolve<IntakeStep>({
          kind: "awaiting-approval",
          item: ITEM,
          branch: "planning/0002-widget",
        }),
    },
    scope: ITEM_SCOPE,
    says: "read it and waits for a person",
    again: { name: "makina-implement", args: "7" },
  },
  {
    ending: "an item with work left",
    ports: {
      source: () => Promise.resolve(fakeSource()),
      intake: () =>
        Promise.resolve<IntakeStep>({ kind: "in-progress", item: ITEM, plans: ["0009-gone"] }),
    },
    scope: ITEM_SCOPE,
    says: "ended with work left",
    again: { name: "makina-implement", args: "7" },
  },
]

test.each(ENDINGS)("$ending stays on the view with why and how to start again", async (ended) => {
  await repository()
  if (ended.scope?.item !== undefined) {
    await trackerSettings()
  }
  const probe = await startWatch(ended.ports, ended.scope)
  await pollUntil(() => probe.outcomes.length > 0, WATCH_POLLS)
  await probe.lifetime.settled()
  const shown = await view()
  expect(shown.state).toBe("needs you")
  expect(shown.blocks.map((block) => block.sentence).join("\n")).toContain(ended.says)
  const commands = shown.blocks
    .flatMap((block) => block.sections)
    .flatMap((section) => {
      if (section.kind === "cards") {
        return section.cards
      }
      return []
    })
    .flatMap((card) => card.actions)
    .map((action) => actionCommand(action))
  expect(commands).toContainEqual(ended.again)
})

test("a run of an item that ends because its tracker changed says so on the view", async () => {
  await repository()
  await trackerSettings()
  const probe = await startWatch(
    { source: () => Promise.resolve(fakeSource()), pollMs: () => SHORT_POLL_MS },
    ITEM_SCOPE,
  )
  await trackerSettings(OTHER_TRACKER)
  await pollUntil(() => probe.outcomes.length > 0, WATCH_POLLS)
  await probe.lifetime.settled()
  const shown = await view()
  expect(shown.state).toBe("needs you")
  expect(shown.blocks[0]?.sentence).toContain("configured tracker differs")
  await trackerSettings()
  const watch = await startWatch({ source: () => Promise.resolve(fakeSource()) })
  expect((await view()).blocks).toEqual([])
  await stopWatch(watch)
})

test("a watch that was on and cannot resume says so, with how to start it again", async () => {
  await repository()
  await writeWatchRecord(root, { root, sessionId: WATCH_SESSION, startedAt: STARTED_AT })
  expect((await view()).watch.text).toContain("resumes when the host starts")
  await resumeWatchAtLoad(
    {
      api: { get: () => Promise.reject(new Error("no such conversation")) },
      log: () => undefined,
      lifetime: new PluginLifetime(),
    } as unknown as Parameters<typeof resumeWatchAtLoad>[0],
    root,
  )
  const shown = await view()
  expect(shown.watch.text).toBe("The watch was on and was not resumed.")
  expect(shown.state).toBe("needs you")
  expect(shown.blocks[0]?.sentence).toContain("It was not resumed: its conversation cannot be read")
  const [restart] = cardActions(shown)
  expect(restart && actionCommand(restart)).toEqual({ name: "makina-watch", args: "" })
})
