import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test"
import { mkdir, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { draftsDir } from "@makina/core/drafts.ts"
import { MAX_SERVICE_PAGES } from "@makina/core/httpClient.ts"
import { plansDirPath } from "@makina/core/planPaths.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import type { WatchPorts } from "@makina/core/watchSession.ts"
import { RESULT_SLUG } from "./commandSessions.ts"
import { cleanUpCommandFixtures, repository, root } from "./pluginImplementationHarness.ts"
import {
  fakeSource,
  ITEM,
  SHORT_POLL_MS,
  startWatch,
  stopWatch,
  trackerSettings,
  unloadWatch,
  WATCH_POLLS,
} from "./watchHarness.ts"

afterEach(cleanUpCommandFixtures)

const INTERVAL_MS = 60_000
const HALF_INTERVAL_MS = INTERVAL_MS / 2

test.each([
  [HALF_INTERVAL_MS, HALF_INTERVAL_MS],
  [INTERVAL_MS + 1, 0],
  [-HALF_INTERVAL_MS, INTERVAL_MS],
])(
  "after a %i ms clock change during a watch notice the remaining wait is %i ms",
  async (elapsed, remaining) => {
    await repository()
    const lifetime = await import("@makina/core/pluginLifetime.ts")
    const delay = spyOn(lifetime, "abortableDelay")
    const start = Date.now()
    setSystemTime(start)
    const probe = await startWatch({ pollMs: () => INTERVAL_MS }, {}, (text) => {
      if (text.includes("it looks again every")) {
        setSystemTime(start + elapsed)
      }
      return Promise.resolve()
    })
    try {
      expect(await pollUntil(() => delay.mock.calls.length > 0, WATCH_POLLS)).toBe(true)
      expect(delay.mock.calls[0]?.[0]).toBe(remaining)
    } finally {
      setSystemTime()
      delay.mockRestore()
      await unloadWatch(probe)
    }
  },
)

test("an undelivered wait notice is retried on the next pass and deduplicated after delivery", async () => {
  await repository()
  const wait =
    "Makina watch: nothing to do: no plan is waiting to be implemented; it looks again every 60 s."
  const failure = "notice delivery unavailable"
  const passes = 3
  let attempts = 0
  const probe = await startWatch({ pollMs: () => SHORT_POLL_MS }, {}, (text) => {
    if (text === wait) {
      attempts += 1
      if (attempts === 1) {
        return Promise.reject(new Error(failure))
      }
    }
    return Promise.resolve()
  })
  try {
    expect(await pollUntil(() => probe.waits >= passes, WATCH_POLLS)).toBe(true)
    expect(probe.notices.filter((text) => text === wait)).toEqual([wait, wait])
    expect(probe.logs.filter((line) => line.includes(failure))).toHaveLength(1)
  } finally {
    await stopWatch(probe)
  }
})

test("the watch names the next page of an incomplete GitHub scan and waits for the next poll", async () => {
  await repository()
  const page = MAX_SERVICE_PAGES + 1
  const probe = await startWatch({
    source: () => Promise.resolve(fakeSource()),
    intake: () => Promise.resolve({ kind: "scanning", page }),
  })
  try {
    expect(await pollUntil(() => probe.waits > 0, WATCH_POLLS)).toBe(true)
    expect(probe.notices.at(-1)).toContain(`more GitHub items remain to check from page ${page}`)
    expect(probe.intakes).toHaveLength(1)
  } finally {
    await stopWatch(probe)
  }
})

test.each(["plans", "tracker"])(
  "an idle %s watch names a plan and its missing prerequisite",
  async (kind) => {
    await repository()
    await writeFile(
      join(plansDirPath(root), RESULT_SLUG, "PLAN.md"),
      "---\ndepends_on: [0009-missing]\n---\n",
    )
    let ports: Partial<WatchPorts> = {}
    if (kind === "tracker") {
      ports = { source: () => Promise.resolve(fakeSource()) }
    }
    const probe = await startWatch(ports)
    try {
      expect(await pollUntil(() => probe.waits > 0, WATCH_POLLS)).toBe(true)
      expect(probe.notices.at(-1)).toContain(
        `${RESULT_SLUG} cannot start yet: 0009-missing: no plan directory`,
      )
      expect(probe.starts).toEqual([])
    } finally {
      await stopWatch(probe)
    }
  },
)

test("the watch names the approval command for a pending proposal", async () => {
  await repository()
  await mkdir(draftsDir(root), { recursive: true })
  await rename(join(plansDirPath(root), RESULT_SLUG), join(draftsDir(root), RESULT_SLUG))
  const probe = await startWatch()
  try {
    expect(await pollUntil(() => probe.waits > 0, WATCH_POLLS)).toBe(true)
    expect(probe.notices.at(-1)).toContain("pending approval: run /makina-approve")
    expect(probe.starts).toEqual([])
  } finally {
    await stopWatch(probe)
  }
})

test("a scoped watch waits on a deferred item without exposing its title or starting another plan", async () => {
  await repository()
  await trackerSettings()
  const source = fakeSource()
  const retry = { at: Date.now(), failures: 1, cause: "sub-issue count mismatch" }
  const probe = await startWatch(
    {
      source: () => Promise.resolve(source),
      intake: () => Promise.resolve({ kind: "deferred" as const, item: ITEM, retry }),
    },
    { item: ITEM.key, tracker: source.target.tracker },
  )
  try {
    expect(await pollUntil(() => probe.waits > 0, WATCH_POLLS)).toBe(true)
    expect(probe.notices.at(-1)).toContain(
      `GitHub item ${ITEM.key} deferred, retry from ${new Date(retry.at).toISOString()}`,
    )
    expect(probe.notices.at(-1)).not.toContain(ITEM.title)
    expect(probe.starts).toEqual([])
    expect(probe.outcomes).toEqual([])
  } finally {
    await stopWatch(probe)
  }
})
