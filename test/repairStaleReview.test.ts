import { afterEach, expect, test } from "bun:test"
import { realpath } from "node:fs/promises"
import { parseFactoryConfig } from "../src/config.ts"
import { createPlanningBranch } from "../src/planningBranch.ts"
import type { PlanBrief } from "../src/planningTypes.ts"
import { RepairDriver } from "../src/repairDriver.ts"
import { completeReport } from "./developerReport.ts"
import { withStateHome } from "./env.ts"
import { removeFixtures, scratchDirectories } from "./execution.ts"
import { mathRepository, reviewedBatch } from "./planFixture.ts"
import { repairSessionHarness } from "./repairSessionHarness.ts"

const TEST_TIMEOUT_MS = 60_000
const cleanup: string[] = []
const scratch = scratchDirectories("repair-stale-review-")
const mathCore: PlanBrief = {
  slug: "math-core",
  objective: "Provide integer addition",
  dependsOn: [],
}

afterEach(async () => {
  await removeFixtures(cleanup.splice(0))
})

test(
  "a reviewer reply that repeats the architect's own report is a stale turn: the review is repeated, never accepted",
  async () => {
    await withStateHome("repair-stale-review-state-", async (stateHome) => {
      cleanup.push(stateHome)
      const root = await realpath(await scratch())
      cleanup.push(root)
      await mathRepository(root, 'base_branch = "main"\n')
      const reviewed = await reviewedBatch(
        await createPlanningBranch(root, "math-stale", "main", [mathCore]),
      )
      const report = completeReport("Repair complete")
      const sessions = repairSessionHarness(root)
      sessions.setWorker(() => Promise.resolve(report))
      const repair = new RepairDriver({
        api: {
          ...sessions.api,
          environment: () => Promise.resolve(),
          clearEnvironment: () => Promise.resolve(),
        },
        root,
        parentId: "conversation",
        brief: "Repair the planning batch",
        config: parseFactoryConfig(""),
        models: { architect: "test/main#high" },
        turns: { retries: 0, backoffMs: 0 },
        requiredTargets: [reviewed.plans[0].slug],
        draft: reviewed,
      })
      const { signal } = new AbortController()
      try {
        await repair.advance(signal)
        const progress = await repair.advance(signal)
        expect(progress.stage).toBe("review")
        expect(progress.done).not.toBe(true)
        expect(progress.evidence).toContain("returned the repair's own report")
      } finally {
        await repair.dispose()
      }
    })
  },
  TEST_TIMEOUT_MS,
)
