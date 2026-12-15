/** The live plan projection on a checkout whose historical records exceed the document cache. */
import { expect, spyOn, test } from "bun:test"
import { mkdir, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadDashboardPlan, loadDashboardPlans } from "../src/dashboard.ts"
import { autoImplementTargets } from "../src/modeRuns.ts"
import { loadNowViewInputs } from "../src/nowViewLoad.ts"
import { formatPlanNumber } from "../src/planNumbers.ts"
import {
  PLAN_SCOPE_DOCUMENT,
  PLAN_STATUS_DOCUMENT,
  planDirPath,
  TASK_PACKETS_DIRECTORY,
} from "../src/planPaths.ts"
import { mapBounded } from "../src/sequential.ts"
import { withDashboardState } from "./dashboardFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const fs = await import("node:fs/promises")
const scratch = scratchDirectories("makina-now-plan-reads-")
const PLAN_COUNT = 150
const PACKETS_PER_PLAN = 18
const FIXTURE_WRITERS = 8
const SETTLED = new Date(0)
const SLUG = "0001-history"

async function writeHistory(root: string): Promise<void> {
  await mapBounded(
    Array.from({ length: PLAN_COUNT }, (_, i) => formatPlanNumber(i + 1)),
    FIXTURE_WRITERS,
    async (number) => {
      const dir = planDirPath(root, `${number}-history`)
      await mkdir(join(dir, TASK_PACKETS_DIRECTORY), { recursive: true })
      const docs = [
        [PLAN_SCOPE_DOCUMENT, "# Scope"],
        [PLAN_STATUS_DOCUMENT, `# Plan ${number} — Old title\n`],
        ...Array.from(
          { length: PACKETS_PER_PLAN },
          (_, i) => [`${TASK_PACKETS_DIRECTORY}/${i}.md`, "# Historical packet"] as const,
        ),
      ] as const
      await Promise.all(
        docs.map(async ([path, content]) => {
          const file = join(dir, path)
          await writeFile(file, content)
          await utimes(file, SETTLED, SETTLED)
        }),
      )
    },
  )
}

test("an unchanged live poll reads no Markdown on a 150-plan checkout and loads a changed or opened plan on the next poll", () =>
  withDashboardState(scratch, "history", async ({ root }) => {
    const poll = () => loadNowViewInputs(root, { work: undefined })
    await writeHistory(root)
    const reads = spyOn(fs, "readFile")
    const markdownReads = () =>
      reads.mock.calls.map(([file]) => String(file)).filter((path) => path.endsWith(".md"))
    try {
      const first = await poll()
      expect(first.plans).toHaveLength(PLAN_COUNT)
      const cold = markdownReads()
      reads.mockClear()
      await poll()
      expect(markdownReads().length).toBe(0)
      expect(cold).toHaveLength(PLAN_COUNT * 2)
      await autoImplementTargets(root)
      expect(markdownReads().length).toBe(0)
      const snapshot = await loadDashboardPlans(root, { previous: [] })
      expect(snapshot).toHaveLength(PLAN_COUNT)
      reads.mockClear()
      await loadDashboardPlans(root, { previous: snapshot })
      expect(markdownReads().length).toBe(0)
      await poll()
      expect(markdownReads().length).toBe(0)
      const dir = planDirPath(root, SLUG)
      const packet = join(TASK_PACKETS_DIRECTORY, "0.md")
      await writeFile(join(dir, packet), "# Revised packet")
      const changed = await loadDashboardPlans(root, { previous: snapshot })
      expect(
        changed.find((plan) => plan.slug === SLUG)?.files.find((file) => file.path === packet)
          ?.content,
      ).toBe("# Revised packet")
      expect(markdownReads()).toEqual([join(dir, packet)])
      await writeFile(join(dir, PLAN_STATUS_DOCUMENT), "# Plan 0001 — New title\n")
      expect((await poll()).plans.find(({ slug }) => slug === SLUG)?.title).toBe("New title")
      const open = await loadNowViewInputs(root, { work: undefined, taskDetails: new Set([SLUG]) })
      expect(open.plans.find(({ slug }) => slug === SLUG)?.tasks).toHaveLength(PACKETS_PER_PLAN)
      expect((await loadDashboardPlan(root, SLUG))?.files).toHaveLength(PACKETS_PER_PLAN + 2)
    } finally {
      reads.mockRestore()
    }
  }))
