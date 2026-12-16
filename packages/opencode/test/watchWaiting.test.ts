import { afterEach, expect, test } from "bun:test"
import { mkdir, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { draftsDir } from "@makina/core/drafts.ts"
import { plansDirPath } from "@makina/core/planPaths.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import type { WatchPorts } from "@makina/core/watchSession.ts"
import { RESULT_SLUG } from "./commandSessions.ts"
import { cleanUpCommandFixtures, repository, root } from "./pluginImplementationHarness.ts"
import { fakeSource, startWatch, stopWatch, WATCH_POLLS } from "./watchHarness.ts"

afterEach(cleanUpCommandFixtures)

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
