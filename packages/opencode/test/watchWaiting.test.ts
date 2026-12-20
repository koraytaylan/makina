import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test"
import { renameSync } from "node:fs"
import { mkdir, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { factoryConfigPath, writeFactoryConfigText } from "@makina/core/config.ts"
import { draftsDir } from "@makina/core/drafts.ts"
import { MAX_SERVICE_PAGES } from "@makina/core/httpClient.ts"
import { plansDirPath } from "@makina/core/planPaths.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import type { WatchPorts } from "@makina/core/watchSession.ts"
import { watchView } from "@makina/core/watchView.ts"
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
  watchRecord,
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

test("the watch shows the next page in status and waits without sending scan progress to chat", async () => {
  await repository()
  const page = MAX_SERVICE_PAGES + 1
  const probe = await startWatch({
    source: () => Promise.resolve(fakeSource()),
    intake: () => Promise.resolve({ kind: "scanning", page }),
  })
  try {
    expect(await pollUntil(() => probe.waits > 0, WATCH_POLLS)).toBe(true)
    const progress = `more GitHub items remain to check from page ${page}`
    expect(
      await pollUntil(async () => {
        const view = await watchView(root)
        return view.kind === "on" && view.now === progress && view.nextLookAt !== undefined
      }, WATCH_POLLS),
    ).toBe(true)
    expect(probe.notices.join("\n")).not.toContain(progress)
    expect(probe.intakes).toHaveLength(1)
  } finally {
    await stopWatch(probe)
  }
})

test("an unchanged queue spanning multiple polls reports idle once across scan cycles", async () => {
  await repository()
  const cycles = 3
  let partial = false
  const probe = await startWatch({
    source: () => Promise.resolve(fakeSource()),
    pollMs: () => SHORT_POLL_MS,
    intake: () => {
      partial = !partial
      if (partial) {
        return Promise.resolve({ kind: "scanning", page: MAX_SERVICE_PAGES + 1 })
      }
      return Promise.resolve({ kind: "idle" })
    },
  })
  try {
    expect(await pollUntil(() => probe.waits >= cycles * 2, WATCH_POLLS)).toBe(true)
    expect(probe.notices.filter((line) => line.includes("it looks again every"))).toEqual([
      "Makina watch: nothing to do: no plan is waiting and GitHub has no new item; it looks again every 60 s.",
    ])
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

test.each(["before the pass", "during the start notice"])(
  "settings that stop parsing %s make the watch wait, and it carries on once they are fixed",
  async (when) => {
    await repository()
    const settings = factoryConfigPath(root)
    const good = await Bun.file(settings).text()
    await writeFile(`${settings}.next`, "base_branch = [\n")
    const breakSettings = () => renameSync(`${settings}.next`, settings)
    let beforeNotice = when === "during the start notice"
    if (!beforeNotice) {
      breakSettings()
    }
    const probe = await startWatch({ pollMs: () => SHORT_POLL_MS }, {}, (text) => {
      if (beforeNotice && text === `Makina watch: implementing ${RESULT_SLUG}.`) {
        beforeNotice = false
        breakSettings()
      }
      return Promise.resolve()
    })
    try {
      expect(
        await pollUntil(
          () => probe.notices.some((text) => text.includes("the factory settings cannot be read")),
          WATCH_POLLS,
        ),
      ).toBe(true)
      const retryPasses = 3
      expect(await pollUntil(() => probe.waits >= retryPasses, WATCH_POLLS)).toBe(true)
      expect(probe.starts).toEqual([])
      expect(probe.sourceReads).toBe(0)
      expect((await watchRecord())?.history?.[RESULT_SLUG]).toBeUndefined()
      const waits = probe.notices.filter((text) => text.includes("it looks again every"))
      expect(waits).toEqual([expect.stringContaining("the factory settings cannot be read")])
      await writeFactoryConfigText(root, good)
      expect(await pollUntil(() => probe.starts.includes(RESULT_SLUG), WATCH_POLLS)).toBe(true)
      expect(
        await pollUntil(
          async () => (await watchRecord())?.history?.[RESULT_SLUG] === null,
          WATCH_POLLS,
        ),
      ).toBe(true)
      expect(probe.starts).toEqual([RESULT_SLUG])
    } finally {
      await stopWatch(probe)
    }
  },
)
