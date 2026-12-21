import { afterEach, expect, test } from "bun:test"
import { readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "@makina/core/config.ts"
import {
  draftRepairScope,
  markDraftReviewed,
  TRAILING_REFERENCE_PUNCTUATION,
  verifyDraftRepair,
} from "@makina/core/draftRepair.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { createPlanningBranch } from "@makina/core/planningBranch.ts"
import { listPlanningRecords, savePlanningRecord } from "@makina/core/planningRecords.ts"
import type { PlanBrief, PlanningRecord } from "@makina/core/planningTypes.ts"
import { planDirPath } from "@makina/core/planPaths.ts"
import { RepairDriver } from "@makina/core/repairDriver.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { removeFixtures, scratchDirectories } from "@makina/core/test/execution.ts"
import { mathRepository, reviewedBatch } from "@makina/core/test/planFixture.ts"
import { repairSessionHarness } from "./repairSessionHarness.ts"

const TEST_TIMEOUT_MS = 60_000
const STATE_PREFIX = "draft-repair-state-"
const mathCore: PlanBrief = {
  slug: "math-core",
  objective: "Provide integer addition",
  dependsOn: [],
}
const cleanup: string[] = []
const scratch = scratchDirectories("draft-repair-")

afterEach(async () => {
  await removeFixtures(cleanup.splice(0))
})

/** A committed repository on `main` whose execution witness needs the seeded fixture. */
async function fixture(): Promise<string> {
  const root = await realpath(await scratch())
  cleanup.push(root)
  await mathRepository(root, 'base_branch = "main"\n')
  return root
}

/** The batch record as the host lists it now, so every assertion reads saved state. */
async function savedBatch(root: string, branch: string): Promise<PlanningRecord> {
  const record = (await listPlanningRecords(root)).find((candidate) => candidate.branch === branch)
  if (!record) {
    throw new Error(`no saved planning batch ${branch}`)
  }
  return record
}

test(
  "a request without a planning reference names no batch, and a bare plan number never names one",
  async () => {
    await withStateHome(STATE_PREFIX, async (stateHome) => {
      cleanup.push(stateHome)
      const root = await fixture()
      const record = await createPlanningBranch(root, "math-tools", "main", [mathCore])
      expect(await draftRepairScope(root, "repair the batch")).toBeUndefined()
      expect(await draftRepairScope(root, `repair ${record.plans[0].slug}`)).toBeUndefined()
      expect(await draftRepairScope(root, "repair 2")).toBeUndefined()
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "a planning reference names its batch and every plan the batch must make approvable",
  async () => {
    await withStateHome(STATE_PREFIX, async (stateHome) => {
      cleanup.push(stateHome)
      const root = await fixture()
      const record = await createPlanningBranch(root, "math-tools", "main", [mathCore])
      const scope = await draftRepairScope(
        root,
        `repair planning:math-tools/${record.plans[0].slug}, please`,
      )
      expect(scope?.record.branch).toBe(record.branch)
      expect(scope?.targets).toEqual(record.plans.map((brief) => brief.slug))
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "a planning reference that names no batch, a malformed plan, a plan outside its batch, several batches or an approved batch is refused",
  async () => {
    await withStateHome(STATE_PREFIX, async (stateHome) => {
      cleanup.push(stateHome)
      const root = await fixture()
      const record = await createPlanningBranch(root, "math-tools", "main", [mathCore])
      const other = await createPlanningBranch(root, "other-tools", "main", [mathCore])
      const plan = record.plans[0].slug
      await expect(draftRepairScope(root, `repair planning:absent/${plan}`)).rejects.toThrow(
        "refused: planning:absent/",
      )
      await expect(draftRepairScope(root, "repair planning:math-tools/core")).rejects.toThrow(
        "does not name a plan as NNNN-slug",
      )
      await expect(
        draftRepairScope(root, `repair planning:math-tools/${other.plans[0].slug}`),
      ).rejects.toThrow("is not a plan of plans/math-tools")
      await expect(
        draftRepairScope(
          root,
          `repair planning:math-tools/${plan} and planning:other-tools/${other.plans[0].slug}`,
        ),
      ).rejects.toThrow("repair names several planning batches")
      await savePlanningRecord({ ...record, approvedOid: record.baseOid })
      await expect(draftRepairScope(root, `repair planning:math-tools/${plan}`)).rejects.toThrow(
        "plans/math-tools is already approved",
      )
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "marking a planning batch reviewed refuses an uncommitted checkout and records the clean HEAD",
  async () => {
    await withStateHome(STATE_PREFIX, async (stateHome) => {
      cleanup.push(stateHome)
      const root = await fixture()
      const record = await createPlanningBranch(root, "math-tools", "main", [mathCore])
      const dirty = join(record.directory, "scratch.txt")
      await writeFile(dirty, "uncommitted\n")
      await expect(markDraftReviewed(record)).rejects.toThrow(
        "has uncommitted changes; nothing was marked reviewed",
      )
      expect((await savedBatch(root, record.branch)).readyOid).toBeUndefined()
      await rm(dirty)
      record.unresolved = "math-core: a finding that stopped authoring"
      await savePlanningRecord(record)
      const readyOid = await markDraftReviewed(record)
      expect(readyOid).toBe(await revParse(record.directory, "HEAD"))
      expect((await savedBatch(root, record.branch)).readyOid).toBe(readyOid)
      expect((await savedBatch(root, record.branch)).unresolved).toBeUndefined()
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "the batch proofs are approval's proofs: a valid batch passes and an unauthored batch is refused",
  async () => {
    await withStateHome(STATE_PREFIX, async (stateHome) => {
      cleanup.push(stateHome)
      const root = await fixture()
      const unauthored = await createPlanningBranch(root, "bare-tools", "main", [mathCore])
      await expect(verifyDraftRepair(unauthored, root)).rejects.toThrow(
        `invalid plan ${unauthored.plans[0].slug}`,
      )
      const reviewed = await reviewedBatch(
        await createPlanningBranch(root, "math-tools", "main", [mathCore]),
      )
      const evidence = await verifyDraftRepair(reviewed, root)
      expect(evidence.length).toBeGreaterThan(0)
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "an accepted planning batch repair is proven as approval proves it and marked reviewed at its repaired commit",
  async () => {
    await withStateHome(STATE_PREFIX, async (stateHome) => {
      cleanup.push(stateHome)
      const root = await fixture()
      const reviewed = await reviewedBatch(
        await createPlanningBranch(root, "math-tools", "main", [mathCore]),
      )
      // A stale reviewed commit: the repair must replace it with the repaired HEAD.
      await savePlanningRecord({ ...reviewed, readyOid: reviewed.baseOid })
      const sessions = repairSessionHarness(root)
      const accept = JSON.stringify({
        verdict: "ACCEPT",
        findings: [],
        targets: reviewed.plans.map((brief) => brief.slug),
        checks: [{ command: "git diff --check", exitCode: 0, output: "" }],
      })
      sessions.setWorker((role) => {
        if (role === "reviewer") {
          return Promise.resolve(accept)
        }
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
        requiredTargets: reviewed.plans.map((brief) => brief.slug),
        draft: reviewed,
      })
      const { signal } = new AbortController()
      try {
        expect(await repair.advance(signal)).toMatchObject({ stage: "review" })
        const progress = await repair.advance(signal)
        const head = await revParse(reviewed.directory, "HEAD")
        expect(progress).toMatchObject({ stage: "done", done: true, outcome: { ok: true } })
        expect(progress.evidence).toContain(`marked independently reviewed at ${head}`)
        expect((await savedBatch(root, reviewed.branch)).readyOid).toBe(head)
      } finally {
        await repair.dispose()
      }
    })
  },
  TEST_TIMEOUT_MS,
)

test("the trailing reference punctuation pattern strips sentence punctuation and a slash from a named plan", () => {
  expect("plan-one.".replace(TRAILING_REFERENCE_PUNCTUATION, "")).toBe("plan-one")
  expect("plan-one/!?".replace(TRAILING_REFERENCE_PUNCTUATION, "")).toBe("plan-one")
  expect("plan-one-2".replace(TRAILING_REFERENCE_PUNCTUATION, "")).toBe("plan-one-2")
})

/** The fake architect's fix: drop the dangling packet link from PLAN.md and commit the repair. */
async function dropDanglingPacketLink(planFile: string, directory: string): Promise<void> {
  const text = await readFile(planFile, "utf8")
  if (text.includes("0099-missing")) {
    const kept = text.split("\n").filter((line) => !line.includes("0099-missing"))
    await writeFile(planFile, kept.join("\n"))
    await commitAll(directory, "fix: drop the link to a packet never written")
  }
}

test(
  "a planning batch that links a missing task packet fails approval's proofs, and a repair drops the link to a reviewed commit",
  async () => {
    await withStateHome(STATE_PREFIX, async (stateHome) => {
      cleanup.push(stateHome)
      const root = await fixture()
      const reviewed = await reviewedBatch(
        await createPlanningBranch(root, "math-links", "main", [mathCore]),
      )
      const [{ slug }] = reviewed.plans
      const planFile = join(planDirPath(reviewed.directory, slug), "PLAN.md")
      await writeFile(
        planFile,
        `${await readFile(planFile, "utf8")}\n- [0099 missing](tasks/0099-missing.md)\n`,
      )
      await commitAll(reviewed.directory, "test: link a packet that was never written")
      await expect(verifyDraftRepair(reviewed, root)).rejects.toThrow(
        "PLAN.md links tasks/0099-missing.md, which is not a task packet",
      )
      const sessions = repairSessionHarness(root)
      const accept = JSON.stringify({
        verdict: "ACCEPT",
        findings: [],
        targets: [slug],
        checks: [{ command: "git diff --check", exitCode: 0, output: "" }],
      })
      sessions.setWorker(async (role) => {
        if (role === "reviewer") {
          return accept
        }
        await dropDanglingPacketLink(planFile, reviewed.directory)
        return completeReport("Repair complete")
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
        requiredTargets: [slug],
        draft: reviewed,
      })
      const { signal } = new AbortController()
      try {
        await repair.advance(signal)
        const progress = await repair.advance(signal)
        const head = await revParse(reviewed.directory, "HEAD")
        expect(progress).toMatchObject({ stage: "done", done: true, outcome: { ok: true } })
        expect((await savedBatch(root, reviewed.branch)).readyOid).toBe(head)
      } finally {
        await repair.dispose()
      }
    })
  },
  TEST_TIMEOUT_MS,
)
