/** The continuation proof after recovery, alone and driven by the repair workflow. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint, slugDir } from "@makina/core/checkpoint.ts"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { recoverFactoryRun } from "@makina/core/recover.ts"
import { verifyFactoryRunRecovery } from "@makina/core/recoverVerify.ts"
import { repairRunPlanRecord } from "@makina/core/repair.ts"
import { RepairDriver } from "@makina/core/repairDriver.ts"
import { repairRequiredTargets } from "@makina/core/repairTargets.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import {
  DEVELOP_FACTORY_CONFIG,
  fixture,
  ONE_REPAIR_REVIEW_ROUND,
  packet,
  RECOVERY_TEST_TIMEOUT_MS,
  REL,
  recoveryDirectories,
  repairFeasibilityManifest,
  SLUG,
} from "@makina/core/test/recoverFixture.ts"
import { required } from "@makina/core/test/required.ts"
import { repairSessionHarness } from "./repairSessionHarness.ts"

setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)
afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

test("repair preserves accepted integration work without falsely publishing it and proves safe continuation", async () => {
  const h = await fixture()
  await mkdir(join(h.path, "src"))
  await writeFile(join(h.path, "src/a.ts"), "export const a = true\n")
  const accepted = await commitAll(h.path, "chore: fixture")
  await writeFile(
    join(h.path, REL, "tasks/0101-a.md"),
    packet("a")
      .replace("status: todo", "status: done")
      .replace('merged_as: ""', `merged_as: "${accepted}"`),
  )
  const integration = await commitAll(h.path, "chore: fixture")
  await writeFile(join(h.root, REL, "tasks/0101-a.md"), packet("a"))
  const published = await commitAll(h.root, "chore: fixture")
  required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid = accepted
  await saveCheckpoint(h.root, h.checkpoint)
  await expect(verifyFactoryRunRecovery(h.root, SLUG)).rejects.toThrow("cannot resume safely")

  await recoverFactoryRun(h.root, "4")
  await verifyFactoryRunRecovery(h.root, SLUG)
  const saved = required(await loadCheckpoint(h.root, SLUG), "await loadCheckpoint h root SLUG")
  expect(saved.tasks).toEqual(h.checkpoint.tasks)
  expect(saved.base).toBe(published)
  expect(await revParse(h.root, "HEAD")).toBe(published)
  expect((await loadPlan(join(h.root, REL))).tasks[0]?.status).toBe("todo")
  const resumed = await loadPlan(join(h.path, REL))
  expect(resumed.tasks[0]?.status).toBe("done")
  expect(resumed.tasks[0]?.mergedAs).toBe(accepted)
  expect(resumed.tasks[1]?.status).toBe("todo")
  expect(await readFile(join(h.path, "src/a.ts"), "utf8")).toBe("export const a = true\n")
  await gitOk(h.path, ["merge-base", "--is-ancestor", integration, "HEAD"])
  await gitOk(h.path, ["merge-base", "--is-ancestor", published, "HEAD"])
  resumed.relPath = REL
  expect(await repairRunPlanRecord(h.path, resumed, saved)).toEqual({ changes: [] })
  expect(await recoverFactoryRun(h.root, "4")).toContain("already current")
})

test("repair refreshes broken integration records even when the saved base is already current", async () => {
  const h = await fixture()
  h.checkpoint.base = h.published
  await saveCheckpoint(h.root, h.checkpoint)
  await expect(verifyFactoryRunRecovery(h.root, SLUG)).rejects.toThrow(
    "preserved work needs repair",
  )
  expect(await recoverFactoryRun(h.root, "4")).toContain("Recovered")
  await verifyFactoryRunRecovery(h.root, SLUG)
  expect(await recoverFactoryRun(h.root, "4")).toContain("already current")
})

test("repair retains owned run history while updating approved status records", async () => {
  const h = await fixture()
  const notes = "## Factory runs\n\nStopped with accepted work preserved.\n"
  await writeFile(
    join(h.path, REL, "STATUS.md"),
    `---\nstatus: in_progress\n---\n# Old status\n\n${notes}`,
  )
  await commitAll(h.path, "chore: fixture")
  await recoverFactoryRun(h.root, "4")
  expect(await readFile(join(h.path, REL, "STATUS.md"), "utf8")).toContain(notes)
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test.each(["missing OID", "unreachable OID"])(
  "repair refuses %s accepted progress without mutation",
  async (kind) => {
    const h = await fixture()
    if (kind === "missing OID") {
      required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid = undefined
    } else {
      required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid = h.published
    }
    await saveCheckpoint(h.root, h.checkpoint)
    const before = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
    await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
      (kind === "missing OID" && "has no landing OID") ||
        "no patch-equivalent commit there replaces it",
    )
    expect(await revParse(h.path, "HEAD")).toBe(h.oldHead)
    expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(before)
  },
)

test("continuation proof handles absent and finished runs but refuses active or unowned runs", async () => {
  const h = await fixture()
  await verifyFactoryRunRecovery(h.root, "0099-absent")
  h.checkpoint.phase = "landed"
  await saveCheckpoint(h.root, h.checkpoint)
  await verifyFactoryRunRecovery(h.root, SLUG)
  h.checkpoint.phase = "running"
  await saveCheckpoint(h.root, h.checkpoint)
  await expect(verifyFactoryRunRecovery(h.root, SLUG)).rejects.toThrow("still active")
  h.checkpoint.phase = "failed"
  await saveCheckpoint(h.root, h.checkpoint)
  await recoverFactoryRun(h.root, "4")
  const saved = required(await loadCheckpoint(h.root, SLUG), "await loadCheckpoint h root SLUG")
  saved.integrationWorktree = h.root
  await saveCheckpoint(h.root, saved)
  await expect(verifyFactoryRunRecovery(h.root, SLUG)).rejects.toThrow("outside factory ownership")
})

test("continuation proof refuses unsafe targets, live locks and uncommitted plan records without changing them", async () => {
  const h = await fixture()
  await recoverFactoryRun(h.root, "4")
  await expect(verifyFactoryRunRecovery(h.root, "../outside")).rejects.toThrow(
    "invalid repair target",
  )
  const release = await acquireLock(h.root, SLUG)
  try {
    await expect(verifyFactoryRunRecovery(h.root, SLUG)).rejects.toThrow("appears active")
  } finally {
    await release()
  }
  await writeFile(join(h.root, REL, "notes.md"), "keep my record\n")
  const checkpoint = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  await expect(verifyFactoryRunRecovery(h.root, SLUG)).rejects.toThrow(
    `Implementation cannot continue: the plan records under docs/plans have uncommitted changes in ${h.root} (${REL}/notes.md)`,
  )
  expect(await readFile(join(h.root, REL, "notes.md"), "utf8")).toBe("keep my record\n")
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(checkpoint)
})

test("continuation proof accepts the person's uncommitted changes outside the plan records and keeps them", async () => {
  const h = await fixture()
  await recoverFactoryRun(h.root, "4")
  await writeFile(join(h.root, "staged.txt"), "staged work\n")
  await gitOk(h.root, ["add", "--", "staged.txt"])
  await writeFile(join(h.root, "user.txt"), "keep my work\n")
  const before = await gitOk(h.root, ["status", "--porcelain"])
  await verifyFactoryRunRecovery(h.root, SLUG)
  expect(await readFile(join(h.root, "user.txt"), "utf8")).toBe("keep my work\n")
  expect(await gitOk(h.root, ["status", "--porcelain"])).toBe(before)
})

test("repair recovers the stale saved baseline itself, so one architect pass and one fresh review accept it", async () => {
  const h = await fixture()
  await mkdir(join(h.taskPath, "src"))
  await writeFile(join(h.taskPath, "src/b.ts"), "export const b = true\n")
  await commitAll(h.taskPath, "chore: fixture")
  await repairFeasibilityManifest(h.root)
  const sessions = repairSessionHarness(h.root)
  sessions.setWorker(async (role) => {
    if (role === "reviewer") {
      await gitOk(h.root, ["diff", "--check"])
      const review = JSON.stringify({
        verdict: "ACCEPT",
        findings: [],
        targets: [SLUG],
        checks: [{ command: "git diff --check", exitCode: 0, output: "" }],
      })
      return `Independently verified.\n\`\`\`json\n${review}\n\`\`\`\nReview finished.`
    }
    return `All verification passed.\n\`\`\`json\n${completeReport("Document fix complete")}\n\`\`\``
  })
  const driver = new RepairDriver({
    api: {
      ...sessions.api,
      environment: () => Promise.resolve(),
      clearEnvironment: () => Promise.resolve(),
    },
    root: h.root,
    parentId: "conversation",
    brief: "Repair interrupted implementation",
    config: parseFactoryConfig(""),
    models: {
      architect: "test/main#high",
    },
    turns: { retries: 0, backoffMs: 0 },
    requiredTargets: await repairRequiredTargets(h.root, ""),
  })
  const { signal } = new AbortController()
  try {
    const repaired = await driver.advance(signal)
    expect(repaired.stage).toBe("review")
    expect(repaired.evidence).toContain(`Host baseline recovery:\nRecovered ${SLUG}`)
    expect((await driver.advance(signal)).outcome?.ok).toBe(true)
    await verifyFactoryRunRecovery(h.root, SLUG)
    expect(sessions.create).toHaveBeenCalledTimes(ONE_REPAIR_REVIEW_ROUND)
  } finally {
    await driver.dispose()
  }
})

test("a repository change during the final continuation proof is rejected after independent ACCEPT", async () => {
  const h = await fixture()
  await mkdir(join(h.taskPath, "src"))
  await writeFile(join(h.taskPath, "src/b.ts"), "export const b = true\n")
  await commitAll(h.taskPath, "chore: fixture")
  await repairFeasibilityManifest(h.root)
  await recoverFactoryRun(h.root, "4")
  // A configured role model makes the continuation proof consult the catalog lookup.
  await mkdir(join(h.root, ".git/info"), { recursive: true })
  await appendFile(join(h.root, ".git/info/exclude"), "/.makina/factory.toml\n")
  await writeFile(
    join(h.root, ".makina/factory.toml"),
    `${DEVELOP_FACTORY_CONFIG}[models]\narchitect = "test/main#high"\n`,
  )
  const sessions = repairSessionHarness(h.root)
  sessions.setWorker((role) => {
    if (role !== "reviewer") {
      return Promise.resolve(completeReport("Repair complete"))
    }
    const review = JSON.stringify({
      verdict: "ACCEPT",
      findings: [],
      targets: [SLUG],
      checks: [{ command: "git diff --check", exitCode: 0, output: "" }],
    })
    return Promise.resolve(`\`\`\`json\n${review}\n\`\`\``)
  })
  const driver = new RepairDriver({
    api: {
      ...sessions.api,
      environment: () => Promise.resolve(),
      clearEnvironment: () => Promise.resolve(),
    },
    root: h.root,
    parentId: "conversation",
    brief: "Repair interrupted implementation",
    config: { ...parseFactoryConfig(DEVELOP_FACTORY_CONFIG), integrationReviewIterations: 1 },
    models: { architect: "test/main#high" },
    turns: { retries: 0, backoffMs: 0 },
    // A shared Git control edit during the proof changes the repair snapshot without dirtying status.
    modelExists: async (_model, root) => {
      await appendFile(join(root, ".git/info/exclude"), "# changed during proof\n")
      return true
    },
    requiredTargets: await repairRequiredTargets(h.root, ""),
  })
  const { signal } = new AbortController()
  try {
    expect(await driver.advance(signal)).toMatchObject({ stage: "review" })
    const outcome = await driver.advance(signal)
    expect(outcome.outcome?.ok).toBe(false)
    expect(outcome.evidence).toContain(
      "Repository changed during the final continuation proof; obtain fresh review",
    )
  } finally {
    await driver.dispose()
  }
})
