import { afterEach, expect, test } from "bun:test"
import { realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { commitDraftRepair } from "../src/draftRepair.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { statusClean } from "../src/gitStatus.ts"
import { createPlanningBranch } from "../src/planningBranch.ts"
import type { PlanBrief } from "../src/planningTypes.ts"
import { planDirPath, planRecordDir } from "../src/planPaths.ts"
import { withStateHome } from "./env.ts"
import { removeFixtures, scratchDirectories } from "./execution.ts"
import { mathRepository, reviewedBatch } from "./planFixture.ts"

const TEST_TIMEOUT_MS = 60_000
const cleanup: string[] = []
const scratch = scratchDirectories("draft-repair-commit-")
const mathCore: PlanBrief = {
  slug: "math-core",
  objective: "Provide integer addition",
  dependsOn: [],
}

afterEach(async () => {
  await removeFixtures(cleanup.splice(0))
})

test(
  "a repair's changes to the batch's plans are committed by the host, and a change outside them is refused",
  async () => {
    await withStateHome("draft-repair-commit-state-", async (stateHome) => {
      cleanup.push(stateHome)
      const root = await realpath(await scratch())
      cleanup.push(root)
      await mathRepository(root, 'base_branch = "main"\n')
      const reviewed = await reviewedBatch(
        await createPlanningBranch(root, "math-commit", "main", [mathCore]),
      )
      const [{ slug }] = reviewed.plans
      await writeFile(
        join(planDirPath(reviewed.directory, slug), "STATUS.md"),
        "---\nstatus: todo\n---\n# Status\nRepaired.\n",
      )
      await commitDraftRepair(reviewed)
      expect(await revParse(reviewed.directory, "HEAD")).not.toBe(reviewed.readyOid)
      expect(await statusClean(reviewed.directory)).toBe(true)
      const before = await revParse(reviewed.directory, "HEAD")
      await writeFile(join(reviewed.directory, "stray.txt"), "outside the plans\n")
      await expect(commitDraftRepair(reviewed)).rejects.toThrow(
        "repair changed files outside the planning batch's plans: stray.txt",
      )
      expect(await revParse(reviewed.directory, "HEAD")).toBe(before)
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "a commit of a batch whose index holds blobs never written still commits the working tree",
  async () => {
    await withStateHome("draft-repair-commit-index-state-", async (stateHome) => {
      cleanup.push(stateHome)
      const root = await realpath(await scratch())
      cleanup.push(root)
      await mathRepository(root, 'base_branch = "main"\n')
      const reviewed = await reviewedBatch(
        await createPlanningBranch(root, "math-index", "main", [mathCore]),
      )
      const [{ slug }] = reviewed.plans
      const status = join(planDirPath(reviewed.directory, slug), "STATUS.md")
      const MissingObjectIdLength = 40
      const missing = "1".repeat(MissingObjectIdLength)
      await gitOk(reviewed.directory, [
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${missing},${planRecordDir(slug)}/STATUS.md`,
      ])
      await writeFile(status, "---\nstatus: todo\n---\n# Status\nRepaired.\n")
      await commitDraftRepair(reviewed)
      expect(await statusClean(reviewed.directory)).toBe(true)
      expect(
        await gitOk(reviewed.directory, ["show", `HEAD:${planRecordDir(slug)}/STATUS.md`]),
      ).toContain("Repaired.")
    })
  },
  TEST_TIMEOUT_MS,
)
