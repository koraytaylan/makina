/** The plan checkout of a run that rests in review: removed with its build output, its branch kept. */
import { expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { CHECKPOINT_FILE, planBranchName, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { releaseCheckoutInReview, releaseDeliveredCheckout } from "../src/deliveryCheckout.ts"
import type { ReviewCheckpoint } from "../src/deliverySettlement.ts"
import { buildDirectory } from "../src/execution.ts"
import { cleanUpLandedPlan } from "../src/factoryLanding.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import { pathPresent } from "../src/fsPath.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { branchExists, branchHead } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import type { Plan } from "../src/types.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { type DeliveredPlan, deliveredPlan } from "./deliveryFixtures.ts"

/** A delivered plan, the run that rests in review on it, and what a release logs. */
interface Released {
  readonly plan: DeliveredPlan
  readonly branch: string
  readonly checkpoint: ReviewCheckpoint
  readonly deps: FactoryDeps
  readonly logs: string[]
}

/** A delivered plan whose run rests in review at its delivered head, `changed` replacing fields. */
async function inReview(changed: Partial<ReviewCheckpoint> = {}): Promise<Released> {
  const plan = await deliveredPlan()
  const branch = planBranchName(plan.slug)
  const checkpoint: ReviewCheckpoint = {
    ...baseCheckpoint(plan.root, {
      slug: plan.slug,
      planDir: `docs/plans/${plan.slug}`,
      base: plan.approval,
      phase: "review",
      planBranch: branch,
      integrationWorktree: plan.worktree,
    }),
    delivery: {
      forge: "github",
      number: 1,
      url: "https://example.test/acme/widgets/pull/1",
      branch,
      head: plan.head,
      rounds: 0,
    },
    ...changed,
  }
  const logs: string[] = []
  const deps = {
    root: plan.root,
    plan: { slug: plan.slug } as Plan,
    log: (line: string) => logs.push(line),
  } as unknown as FactoryDeps
  return { plan, branch, checkpoint, deps, logs }
}

/** The checkouts Git still lists for `root`, as one text. */
function listedCheckouts(root: string): Promise<string> {
  return gitOk(root, ["worktree", "list", "--porcelain"])
}

/** What a release that keeps the checkout leaves: the checkout there, and one line saying why. */
function kept(run: Released, reason: string): { present: boolean; logs: string[] } {
  const { plan } = run
  return {
    present: true,
    logs: [`${plan.slug}: the plan checkout ${plan.worktree} is kept: ${reason}`],
  }
}

/** Release `run`'s checkout; whether it is still there, and what was logged. */
async function release(run: Released): Promise<{ present: boolean; logs: string[] }> {
  await releaseDeliveredCheckout(run.deps, run.checkpoint)
  return { present: await pathPresent(run.plan.worktree), logs: run.logs }
}

test("the checkout of a run in review is removed with its build output, and its branch keeps the delivered commit", async () => {
  const run = await inReview()
  const { plan, branch, logs } = run
  const build = buildDirectory(plan.worktree)
  await mkdir(join(build, "target"), { recursive: true })
  await writeFile(join(build, "target", "artifact"), "built\n")
  // What Git ignores is build output of the checkout, and goes with it.
  await mkdir(join(plan.worktree, ".makina", "factory"), { recursive: true })
  await writeFile(join(plan.worktree, ".makina", "factory", "leftover"), "ignored\n")
  await releaseDeliveredCheckout(run.deps, run.checkpoint)
  expect(await pathPresent(plan.worktree)).toBe(false)
  expect(await pathPresent(build)).toBe(false)
  expect(await listedCheckouts(plan.root)).not.toContain(plan.worktree)
  expect(await branchHead(plan.root, branch)).toBe(plan.head)
  expect(logs).toEqual([
    `${plan.slug}: removed the plan checkout ${plan.worktree}; ${branch} keeps the delivered ${shortOid(plan.head)}`,
  ])
})

test("a fresh checkout attaches to the kept branch at the delivered commit, and is removed again", async () => {
  const run = await inReview()
  const { plan, branch } = run
  await releaseDeliveredCheckout(run.deps, run.checkpoint)
  await gitOk(plan.root, ["worktree", "add", "-q", plan.worktree, branch])
  expect(await gitOk(plan.worktree, ["rev-parse", "HEAD"])).toBe(`${plan.head}\n`)
  await releaseDeliveredCheckout(run.deps, run.checkpoint)
  expect(await pathPresent(plan.worktree)).toBe(false)
})

test("a checkout that is already gone changes nothing and logs nothing", async () => {
  const run = await inReview()
  await releaseDeliveredCheckout(run.deps, run.checkpoint)
  run.logs.length = 0
  await releaseDeliveredCheckout(run.deps, run.checkpoint)
  expect(run.logs).toEqual([])
  expect(await branchHead(run.plan.root, run.branch)).toBe(run.plan.head)
})

test("a checkout with uncommitted work is kept", async () => {
  const run = await inReview()
  await writeFile(join(run.plan.worktree, "unsaved.txt"), "not committed\n")
  expect(await release(run)).toEqual(kept(run, "it has uncommitted changes"))
})

test("a checkout that left its plan branch is kept", async () => {
  const run = await inReview()
  await gitOk(run.plan.worktree, ["checkout", "-q", "--detach"])
  expect(await release(run)).toEqual(kept(run, `it is on a detached HEAD, not ${run.branch}`))
})

test("a checkout with a commit the request does not hold is kept", async () => {
  const run = await inReview()
  const { plan, branch } = run
  await writeFile(join(plan.worktree, "later.txt"), "after the delivery\n")
  const later = await commitAll(plan.worktree, "test: a commit after the delivery")
  const at = shortOid(later)
  const reason = `${branch} is at ${at} and the checkout at ${at}, not the delivered ${shortOid(plan.head)}`
  expect(await release(run)).toEqual(kept(run, reason))
})

test.each([
  ["stopped", { phase: "stopped" }],
  ["answering a feedback round", { phase: "integrating" }],
] as const)("the checkout of a run that is %s is kept", async (_name, changed) => {
  const run = await inReview(changed)
  expect(await release(run)).toEqual(kept(run, "its run does not rest in review"))
})

test("the checkout of a run whose feedback round is recorded is kept", async () => {
  const run = await inReview()
  run.checkpoint.delivery.round = { kept: run.plan.head }
  expect(await release(run)).toEqual(kept(run, "its run does not rest in review"))
})

test("a checkout that cannot be looked at is logged as not removed, and nothing is thrown", async () => {
  const run = await inReview()
  const { plan, logs } = run
  const file = join(plan.parent, "not-a-checkout")
  await writeFile(file, "a file where the checkout is recorded\n")
  await releaseDeliveredCheckout(run.deps, { ...run.checkpoint, integrationWorktree: file })
  expect(logs).toHaveLength(1)
  expect(logs[0]).toStartWith(`${plan.slug}: the plan checkout was not removed: `)
  expect(await pathPresent(file)).toBe(true)
  expect(await pathPresent(plan.worktree)).toBe(true)
})

test("the saved run decides: one in review gives its checkout up, any other keeps it", async () => {
  const run = await inReview()
  const { plan } = run
  await releaseCheckoutInReview(run.deps)
  expect(await pathPresent(plan.worktree)).toBe(true)
  await saveCheckpoint(plan.root, { ...run.checkpoint, delivery: undefined, phase: "stopped" })
  await releaseCheckoutInReview(run.deps)
  expect(await pathPresent(plan.worktree)).toBe(true)
  expect(run.logs).toEqual([])
  await saveCheckpoint(plan.root, run.checkpoint)
  await releaseCheckoutInReview(run.deps)
  expect(await pathPresent(plan.worktree)).toBe(false)
})

test("a saved run that names another checkout or branch than its plan's own is left alone", async () => {
  const run = await inReview()
  const { plan } = run
  await saveCheckpoint(plan.root, { ...run.checkpoint, planBranch: "plan/another" })
  await releaseCheckoutInReview(run.deps)
  expect(await pathPresent(plan.worktree)).toBe(true)
  const elsewhere = join(plan.parent, "elsewhere")
  await gitOk(plan.root, ["worktree", "move", plan.worktree, elsewhere])
  await saveCheckpoint(plan.root, { ...run.checkpoint, integrationWorktree: elsewhere })
  await releaseCheckoutInReview(run.deps)
  expect(await pathPresent(elsewhere)).toBe(true)
  expect(run.logs).toEqual([])
})

test("a saved run that cannot be read is logged and keeps its checkout", async () => {
  const run = await inReview()
  const { plan, logs } = run
  const path = join(slugDir(plan.root, plan.slug), CHECKPOINT_FILE)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, "{ not a checkpoint")
  await releaseCheckoutInReview(run.deps)
  expect(logs).toHaveLength(1)
  expect(logs[0]).toStartWith(`${plan.slug}: the plan checkout was not looked at: `)
  expect(await pathPresent(plan.worktree)).toBe(true)
})

test("a landing cleans up after a checkout that was removed at delivery, with no failure", async () => {
  const run = await inReview()
  const { plan, branch, logs } = run
  await releaseDeliveredCheckout(run.deps, run.checkpoint)
  logs.length = 0
  await cleanUpLandedPlan(run.deps, branch, plan.worktree)
  expect(logs).toEqual([])
  expect(await branchExists(plan.root, branch)).toBe(false)
})

test("a landing removes its missing integration checkout registration and keeps another missing registration", async () => {
  const run = await inReview()
  const { plan, branch, logs } = run
  const personal = join(plan.parent, "personal")
  await gitOk(plan.root, ["worktree", "add", "-q", "--detach", personal])
  await rm(personal, { recursive: true })
  await rm(plan.worktree, { recursive: true })

  await cleanUpLandedPlan(run.deps, branch, plan.worktree)

  const listing = await listedCheckouts(plan.root)
  expect(listing).toContain(personal)
  expect(listing).not.toContain(plan.worktree)
  expect(await branchExists(plan.root, branch)).toBe(false)
  expect(logs).toEqual([])
})
