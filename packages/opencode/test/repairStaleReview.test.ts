import { afterEach, expect, test } from "bun:test"
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { attemptRecordDirectory } from "@makina/core/attemptRecord.ts"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { createPlanningBranch } from "@makina/core/planningBranch.ts"
import type { PlanBrief } from "@makina/core/planningTypes.ts"
import { RepairDriver } from "@makina/core/repairDriver.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { removeFixtures, scratchDirectories } from "@makina/core/test/execution.ts"
import { mathRepository, reviewedBatch } from "@makina/core/test/planFixture.ts"
import { repairSessionHarness } from "./repairSessionHarness.ts"

const TEST_TIMEOUT_MS = 60_000
const cleanup: string[] = []
const scratch = scratchDirectories("repair-stale-review-")
/** The one journal the driver wrote under this root's attempt records, parsed. */
async function newestJournal(
  root: string,
): Promise<{ subject: string; entries: { message: string }[] }> {
  const directory = join(attemptRecordDirectory(root, "repairs"), "journal")
  const [file] = await readdir(directory)
  return JSON.parse(await readFile(join(directory, file ?? ""), "utf8"))
}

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
        expect(progress.evidence).toContain("returned a repair report")
        const journal = await newestJournal(root)
        expect(journal.subject).toBe(reviewed.branch)
        expect(journal.entries.map((entry) => entry.message)).toEqual(
          expect.arrayContaining(["architect stage started", "reviewer replied"]),
        )
      } finally {
        await repair.dispose()
      }
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "a repair whose journal cannot be written fails with that cause, and runs no step",
  async () => {
    await withStateHome("repair-journal-state-", async (stateHome) => {
      cleanup.push(stateHome)
      const root = await realpath(await scratch())
      cleanup.push(root)
      await mathRepository(root, 'base_branch = "main"\n')
      const reviewed = await reviewedBatch(
        await createPlanningBranch(root, "math-journal", "main", [mathCore]),
      )
      // A file where the journal directory must be makes every journal write fail.
      const blocked = join(attemptRecordDirectory(root, "repairs"), "journal")
      await mkdir(attemptRecordDirectory(root, "repairs"), { recursive: true })
      await writeFile(blocked, "not a directory\n")
      const sessions = repairSessionHarness(root)
      let workerRuns = 0
      sessions.setWorker(() => {
        workerRuns += 1
        return Promise.resolve(completeReport("Repair complete"))
      })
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
        const progress = await repair.advance(signal)
        expect(progress).toMatchObject({ done: true, outcome: { ok: false } })
        expect(progress.evidence).toContain("Repair journal could not be written")
        expect(workerRuns).toBe(0)
      } finally {
        await repair.dispose()
      }
    })
  },
  TEST_TIMEOUT_MS,
)
