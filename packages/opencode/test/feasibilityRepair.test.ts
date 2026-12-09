import { afterEach, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { runLockIsLive } from "@makina/core/checkpointLock.ts"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { INVOKING_SESSION_ID_KEY } from "@makina/core/externalKeys.ts"
import { runFactory } from "@makina/core/factory.ts"
import { verifyPlanningExecution, verifyRepairFeasibility } from "@makina/core/feasibility.ts"
import { implementationAdmission } from "@makina/core/feasibilityAdmission.ts"
import { configuredModelIssue } from "@makina/core/feasibilityModels.ts"
import { gitOk } from "@makina/core/git.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { RepairDriver } from "@makina/core/repairDriver.ts"
import { repairRequiredTargets } from "@makina/core/repairTargets.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"
import {
  feasibilityDirectories,
  fileAppears,
  fixture,
  models,
  REFUSAL_PREFIX,
  refusedFixture,
  replaceRecord,
  SLUG,
  STOPPED_PREFLIGHT_TIMEOUT_MS,
  savedRun,
  scratchDirectory,
  signal,
  withDependency,
} from "./feasibilityFixtures.ts"
import { repairSessionHarness } from "./repairSessionHarness.ts"

afterEach(() => removeFixtures(feasibilityDirectories.splice(0)))

test.each([
  ["undeclared witness", "unavailable preflight check"],
  ["missing execution route", "execution_checks covering every pending task"],
  ["failed baseline", "Plan feasibility failed"],
  ["missing proof", "no approved lightweight proof"],
  ["conflicting proof", "conflicts with factory configuration"],
  ["dirty checkout", "plan records under docs/plans have uncommitted changes"],
  ["wrong branch", "check out the base branch first"],
  ["unfinished dependency", "refused"],
])("repair and implementation agree before a checkpoint exists: %s", async (kind, message) => {
  const root = await refusedFixture(kind)
  const plan = await loadPlan(join(root, "docs/plans", SLUG))
  const h = repairSessionHarness(root)
  h.api.environment = () => Promise.resolve()
  const config = parseFactoryConfig(await readFile(join(root, ".makina/factory.toml"), "utf8"))
  const refusal = await runFactory({
    root,
    plan,
    config,
    api: h.api,
    [INVOKING_SESSION_ID_KEY]: "conversation",
    toolCalling: "code-mode",
    log: () => undefined,
  })
  expect(refusal).toContain(message)
  expect(h.create).not.toHaveBeenCalled()
  expect(await loadCheckpoint(root, SLUG)).toBeUndefined()
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow(refusal.replace(REFUSAL_PREFIX, ""))
  h.sessions.set("conversation", { title: "conversation" })
  const driver = new RepairDriver({
    api: h.api,
    root,
    parentId: "conversation",
    brief: "Repair original admission refusal",
    config: { ...config, integrationReviewIterations: 1 },
    models,
    turns: { retries: 1, backoffMs: 1 },
    requiredTargets: await repairRequiredTargets(root, ""),
  })
  expect(await driver.advance(signal())).toMatchObject({ stage: "review" })
  const outcome = await driver.advance(signal())
  expect(outcome.outcome?.ok).toBe(false)
  expect(outcome.evidence).toContain(message)
  expect(await loadCheckpoint(root, SLUG)).toBeUndefined()
  await driver.dispose()
})

test(
  "a stop requested during the witness preflight cancels it and refuses admission",
  async () => {
    const parent = await scratchDirectory()
    const started = join(parent, "witness-started")
    const { root, plan } = await fixture(`touch ${started} && sleep 120`)
    const h = repairSessionHarness(root)
    h.api.environment = () => Promise.resolve()
    const config = parseFactoryConfig(await readFile(join(root, ".makina/factory.toml"), "utf8"))
    const report = runFactory({
      root,
      plan,
      config,
      api: h.api,
      [INVOKING_SESSION_ID_KEY]: "conversation",
      toolCalling: "code-mode",
      log: () => undefined,
    })
    // The lock is held before preflight, so the kill switch can target the run mid-witness.
    await fileAppears(started)
    expect(await runLockIsLive(root, SLUG)).toBe(true)
    await requestStop(root, SLUG, "dashboard")
    expect(await report).toBe("stopped safely before admission: stop requested from the dashboard")
    expect(await runLockIsLive(root, SLUG)).toBe(false)
    expect(h.create).not.toHaveBeenCalled()
    expect(await loadCheckpoint(root, SLUG)).toBeUndefined()
  },
  STOPPED_PREFLIGHT_TIMEOUT_MS,
)

test("repair refuses nonexistent targets rather than treating absent run state as readiness", async () => {
  const { root } = await fixture()
  await expect(
    verifyRepairFeasibility(root, "0005-missing", { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow()
})

test("admission catches ignored, uncommitted packets before startup or repair acceptance", async () => {
  const { root } = await fixture()
  const packet = `docs/plans/${SLUG}/tasks/0101-proof.md`
  await gitOk(root, ["rm", "--cached", "--", packet])
  await writeFile(join(root, ".gitignore"), `.makina/\n/${packet}\n`)
  await gitOk(root, ["add", ".gitignore"])
  await gitOk(root, ["commit", "-qm", "test: ignored packet is absent from baseline"])
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("document is not committed")
  expect(await loadCheckpoint(root, SLUG)).toBeUndefined()
})

test("ordinary admission refuses a stale saved baseline without changing its checkpoint", async () => {
  const { root } = await fixture()
  await savedRun(root)
  const before = await loadCheckpoint(root, SLUG)
  await writeFile(join(root, "user.txt"), "new baseline\n")
  await gitOk(root, ["add", "user.txt"])
  await gitOk(root, ["commit", "-qm", "test: advance baseline"])
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("repair its saved run first")
  expect(await loadCheckpoint(root, SLUG)).toEqual(before)
})

test("admission refuses a hijacked preserved checkout before any work is dispatched", async () => {
  const { root } = await fixture()
  await savedRun(root)
  const checkpoint = await loadCheckpoint(root, SLUG)
  if (!checkpoint) {
    throw new Error("missing fixture checkpoint")
  }
  await gitOk(checkpoint.integrationWorktree, ["switch", "-c", "user-branch"])
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("outside factory ownership")
  expect(await gitOk(checkpoint.integrationWorktree, ["branch", "--show-current"])).toBe(
    "user-branch\n",
  )
})

test("repair independently executes baseline witnesses for never-started plans before accepting", async () => {
  const { root } = await fixture("printf 'witness executed'")
  const h = repairSessionHarness(root)
  h.api.environment = () => Promise.resolve()
  h.sessions.set("conversation", { title: "conversation" })
  const driver = new RepairDriver({
    api: h.api,
    root,
    parentId: "conversation",
    brief: "Prove a never-started plan can begin",
    config: parseFactoryConfig('base_branch="main"'),
    models,
    turns: { retries: 1, backoffMs: 1 },
    requiredTargets: await repairRequiredTargets(root, ""),
  })
  expect(await driver.advance(signal())).toMatchObject({ stage: "review" })
  const accepted = await driver.advance(signal())
  expect(accepted.outcome?.ok).toBe(true)
  // The rerun witness's own output reaches the repair journal, which keeps the whole proof record.
  const journal = await readFile(journalPathOf(accepted.evidence), "utf8")
  expect(journal).toContain(`Preflight '${SLUG}'`)
  expect(journal).toContain("witness executed")
  expect(await loadCheckpoint(root, SLUG)).toBeUndefined()
  expect((await loadPlan(join(root, "docs/plans", SLUG))).tasks[0].status).toBe("todo")
  await driver.dispose()
})

test("repair feasibility of a plan with nothing left to run proves nothing and refuses nothing", async () => {
  const { root } = await fixture()
  const landing = (await gitOk(root, ["rev-parse", "HEAD"])).trim()
  await replaceRecord(
    root,
    "tasks/0101-proof.md",
    "status: todo\nmerged_as: ''",
    `status: done\nmerged_as: '${landing}'`,
  )
  const head = await gitOk(root, ["rev-parse", "HEAD"])
  expect(
    await verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).toEqual([])
  expect(await loadCheckpoint(root, SLUG)).toBeUndefined()
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("admission cancellation reaches pending configured-model catalog lookups", async () => {
  const { root, plan } = await fixture()
  const config = parseFactoryConfig(
    ['base_branch = "main"', "[models]", 'reviewer = "test/slow"'].join("\n"),
  )
  const controller = new AbortController()
  const received: (AbortSignal | undefined)[] = []
  let started: () => void = () => undefined
  const pending = new Promise<void>((resolve) => {
    started = resolve
  })
  // Like the host catalog request, the lookup settles only when its signal aborts.
  const modelExists = (_model: string, _root: string, lookupSignal?: AbortSignal) => {
    received.push(lookupSignal)
    started()
    return new Promise<boolean>((_resolve, reject) => {
      lookupSignal?.addEventListener("abort", () => reject(lookupSignal.reason), { once: true })
    })
  }
  const stop = new Error("stopped by the dashboard")
  const admission = implementationAdmission(root, plan, config, {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    log: () => undefined,
    signal: controller.signal,
    modelExists,
  })
  await pending
  controller.abort(stop)
  await expect(admission).rejects.toBe(stop)
  expect(received).toEqual([controller.signal])
  // An already-aborted signal rejects before any lookup instead of refusing.
  await expect(
    configuredModelIssue(root, config, {
      grammar: OPENCODE_MODEL_GRAMMAR,
      modelExists,
      signal: controller.signal,
    }),
  ).rejects.toBe(stop)
  expect(received).toHaveLength(1)
})

test("planning execution refuses a plan without preflight checks instead of proving it unpinned", async () => {
  const { root, plan } = await fixture()
  await expect(
    verifyPlanningExecution(root, { ...plan, preflightChecks: undefined }),
  ).rejects.toThrow(`plan ${SLUG} must declare baseline-only preflight_checks`)
})

test("a repair defers a target waiting on an unfinished dependency, and refuses any other dependency problem", async () => {
  const { root } = await fixture()
  const dependency = "0003-dep"
  await withDependency(root, dependency, "📋 Planned", "todo")
  const deferred = await verifyRepairFeasibility(root, SLUG, {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
  })
  expect(deferred).toHaveLength(1)
  expect(deferred[0]).toContain(`${SLUG} waits on ${dependency}`)
  expect(deferred[0]).toContain("runs when they complete")

  // A dependency whose own and roll-up records disagree is not provably unfinished, so it stays refused.
  await withDependency(root, dependency, "📋 Planned", "completed")
  await expect(
    verifyRepairFeasibility(root, SLUG, { modelGrammar: OPENCODE_MODEL_GRAMMAR }),
  ).rejects.toThrow("cannot start yet")
})

/** The journal path the repair names in its evidence. */
const REPAIR_JOURNAL_PATTERN = /Repair journal: (?<path>\S+)/u

function journalPathOf(evidence: string): string {
  return REPAIR_JOURNAL_PATTERN.exec(evidence)?.groups?.path ?? ""
}
