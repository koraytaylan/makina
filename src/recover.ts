import { execFile } from "node:child_process"
import { stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { acquireLock, loadCheckpoint, saveCheckpoint, slugDir } from "./checkpoint.ts"
import { parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import { commitAll, currentBranch, gitOk, repositoryRoot, revParse, statusClean } from "./git.ts"
import {
  integrationEditsFingerprint,
  integrationEditsSnapshot,
  PLAN_RECORDS_ROOT,
} from "./integrationEdits.ts"
import { isolatedCheckout } from "./lifecycle.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { loadPlan, withFrontmatter } from "./plan.ts"
import {
  approvedPlanRef,
  planRecordIntegrityIssues,
  repairedPlanDocument,
  restorePlanRecord,
} from "./planRecord.ts"
import { resolvePlanDir } from "./resolvePlanDir.ts"
import type { Checkpoint, FactoryConfig, Plan } from "./types.ts"

interface RecoveryCheckout {
  path: string
  branch: string
  head: string
  tree: string
}

const TREE_REQUEST_TIMEOUT_MS = 10_000

/** An ephemeral readiness view backed by owned integration history, never published completion. */
export async function verifiedExecutionBaseline(
  root: string,
  plan: Plan,
  config: FactoryConfig,
): Promise<{ plan: Plan; ref: string; approvalRef: string; unchanged: () => Promise<void> }> {
  await verifyFactoryRunAdmission(root, plan, config)
  const checkpoint = await loadCheckpoint(root, plan.slug)
  const base = await revParse(root, "HEAD")
  if (!checkpoint || checkpoint.phase === "landed")
    return {
      plan,
      ref: base,
      approvalRef: base,
      unchanged: async () => {
        await assertBaselineCheckout(root, config.baseBranch, base)
        if (JSON.stringify(await loadCheckpoint(root, plan.slug)) !== JSON.stringify(checkpoint))
          throw new Error("Execution baseline changed during readiness proof")
      },
    }
  const checkout = recoveryCheckoutPaths(root, plan, checkpoint)[0]!
  const allowOverlay = resumableIntegrationEdits(plan, checkpoint, checkout)
  const overlay = await assertOwnedCheckout(root, checkout, allowOverlay)
  const integration = await revParse(checkout.path, "HEAD")
  await verifyProgress(root, plan, checkpoint, { base, integration })
  const approved = approvedPlanRef(checkpoint)
  const issues = await planRecordIntegrityIssues(
    root,
    checkpoint.planDir,
    approved,
    checkpoint.planBranch,
  )
  // Startup already repairs committed derived-record drift; prove that exact projection without moving a branch.
  const ref = issues.length
    ? await projectedExecutionRef(root, plan, checkpoint, integration)
    : integration
  const integrated = issues.length
    ? undefined
    : await loadIntegratedPlan(
        root,
        checkout.path,
        checkpoint,
        await planRecordDirty(checkout.path),
      )
  return {
    plan: executionProgressPlan(plan, checkpoint, integrated),
    ref,
    approvalRef: base,
    unchanged: async () => {
      await assertBaselineCheckout(root, config.baseBranch, base)
      if ((await assertOwnedCheckout(root, checkout, allowOverlay)) !== overlay)
        throw new Error("Interrupted integration edits changed during readiness proof")
      if (
        (await revParse(checkout.path, "HEAD")) !== integration ||
        JSON.stringify(await loadCheckpoint(root, plan.slug)) !== JSON.stringify(checkpoint)
      )
        throw new Error("Saved execution baseline changed during readiness proof")
      await verifyFactoryRunAdmission(root, plan, config)
    },
  }
}

async function planRecordDirty(checkout: string): Promise<boolean> {
  const status = await gitOk(checkout, [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    PLAN_RECORDS_ROOT,
  ])
  return status.trim() !== ""
}

/**
 * Read saved task records from the committed plan branch when a lost fixer left
 * unauthorized plan-record edits. Read-only admission must judge the approved
 * record, never the dirty overlay that the host will discard under its lock.
 */
function loadIntegratedPlan(
  root: string,
  checkout: string,
  checkpoint: Checkpoint,
  dirty: boolean,
): Promise<Plan> {
  if (!dirty) return loadPlan(join(checkout, checkpoint.planDir))
  return isolatedCheckout(root, checkpoint.planBranch, (directory) =>
    loadPlan(join(directory, checkpoint.planDir)),
  )
}

function executionProgressPlan(plan: Plan, checkpoint: Checkpoint, integrated?: Plan): Plan {
  const tasks = plan.tasks.map((task) => {
    const progress = checkpoint.tasks[task.id]
    if (progress?.stage !== "done") return task
    const record = integrated?.tasks.find((candidate) => candidate.id === task.id)
    if (integrated && (record?.status !== "done" || record.mergedAs !== progress.landingOid))
      throw new Error(`Saved completion for ${task.id} disagrees with integration records`)
    return { ...task, status: "done" as const, mergedAs: progress.landingOid! }
  })
  return { ...plan, tasks }
}

async function projectedExecutionRef(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  head: string,
): Promise<string> {
  const tree = await recoveryTree(root, head, checkpoint.base, { plan, checkpoint })
  return (
    await gitOk(root, [
      "commit-tree",
      tree,
      "-p",
      head,
      "-m",
      "chore: disposable execution-record projection",
    ])
  ).trim()
}

async function assertBaselineCheckout(root: string, branch: string, head: string): Promise<void> {
  if (
    (await revParse(root, "HEAD")) !== head ||
    (await currentBranch(root)) !== branch ||
    !(await statusClean(root))
  )
    throw new Error("Execution baseline checkout changed during readiness proof")
}

/** Refuse stale baselines or hijacked checkouts before ordinary resume can mutate saved work. */
export async function verifyFactoryRunAdmission(
  root: string,
  plan: Plan,
  config: FactoryConfig,
): Promise<void> {
  await assertNoGitOperation(root)
  const checkpoint = await loadCheckpoint(root, plan.slug)
  if (!checkpoint || checkpoint.phase === "landed") return
  if (
    checkpoint.base !== (await revParse(root, "HEAD")) ||
    checkpoint.baseBranch !== config.baseBranch
  ) {
    throw new Error(
      `Implementation cannot resume safely for ${plan.slug}; repair its saved run first`,
    )
  }
  const checkouts = recoveryCheckoutPaths(root, plan, checkpoint)
  await checkouts.reduce(async (previous, checkout) => {
    await previous
    const exists = await stat(checkout.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    if (exists)
      await assertOwnedCheckout(
        root,
        checkout,
        resumableIntegrationEdits(plan, checkpoint, checkout),
      )
  }, Promise.resolve())
}

function resumableIntegrationEdits(
  plan: Plan,
  checkpoint: Checkpoint,
  checkout: Pick<RecoveryCheckout, "path" | "branch">,
): boolean {
  return (
    ["failed", "stopped"].includes(checkpoint.phase) &&
    checkout.path === checkpoint.integrationWorktree &&
    checkout.branch === checkpoint.planBranch &&
    plan.tasks.some((task) => !task.gated) &&
    plan.tasks.every((task) => task.gated || checkpoint.tasks[task.id]?.stage === "done") &&
    Object.values(checkpoint.tasks).every((task) => task.stage === "done")
  )
}

/** Under the factory run lock, checkpoint interrupted integration edits as UNACCEPTED before fresh gates/review. */
export async function preserveIntegrationEdits(
  root: string,
  plan: Plan,
  config: FactoryConfig,
  log?: (message: string) => void,
): Promise<string | undefined> {
  await verifyFactoryRunAdmission(root, plan, config)
  const checkpoint = await loadCheckpoint(root, plan.slug)
  if (!checkpoint || checkpoint.phase === "landed") return
  await assertBaselineCheckout(root, config.baseBranch, checkpoint.base)
  const checkout = recoveryCheckoutPaths(root, plan, checkpoint)[0]!
  const overlay = await assertOwnedCheckout(
    root,
    checkout,
    resumableIntegrationEdits(plan, checkpoint, checkout),
  )
  if (!overlay) return
  await verifyProgress(root, plan, checkpoint, {
    base: checkpoint.base,
    integration: await revParse(checkout.path, "HEAD"),
  })
  if ((await integrationEditsFingerprint(checkout.path)) !== overlay)
    throw new Error("Interrupted integration edits changed before checkpointing")
  if (await discardProtectedPlanEdits(checkout.path))
    log?.(
      `Discarded unauthorized plan-record edits in ${checkout.path}; the committed approved record is unchanged`,
    )
  if (await statusClean(checkout.path)) return
  const snapshot = await integrationEditsSnapshot(checkout.path)
  await preserveIntegrationIndex(checkout, snapshot)
  await commitAll(checkout.path, "chore: preserve unaccepted interrupted integration edits")
  if (!(await statusClean(checkout.path)))
    throw new Error(
      "Integration checkout changed while preserving interrupted edits; fresh verification is required",
    )
  return revParse(checkout.path, "HEAD")
}

/** Roles never write approved plan records; discard such overlay edits before preserving the remainder. */
async function discardProtectedPlanEdits(checkout: string): Promise<boolean> {
  if (!(await planRecordDirty(checkout))) return false
  await restorePlanRecord(checkout, PLAN_RECORDS_ROOT)
  return true
}

/** Retain staged-only bytes in ancestry before staging the final working tree; a crash leaves both recoverable. */
async function preserveIntegrationIndex(
  checkout: Pick<RecoveryCheckout, "path" | "branch">,
  snapshot: string,
): Promise<void> {
  const head = await revParse(checkout.path, "HEAD")
  const tree = (await gitOk(checkout.path, ["write-tree"])).trim()
  if (tree === (await revParse(checkout.path, "HEAD^{tree}"))) return
  const staged = (
    await gitOk(checkout.path, [
      "commit-tree",
      tree,
      "-p",
      head,
      "-m",
      "chore: preserve unaccepted integration staging",
    ])
  ).trim()
  if ((await integrationEditsSnapshot(checkout.path)) !== snapshot)
    throw new Error("Interrupted integration index changed before checkpointing")
  await gitOk(checkout.path, ["update-ref", `refs/heads/${checkout.branch}`, staged, head])
}

/** Read-only acceptance proof: a saved interrupted run must be ready to resume, not merely documented. */
export async function verifyFactoryRunRecovery(root: string, slug: string): Promise<void> {
  if (!planDirectoryPattern.test(slug)) throw new Error("refused: invalid repair target plan slug")
  const checkpoint = await loadCheckpoint(root, slug)
  if (!checkpoint || checkpoint.phase === "landed") return
  const release = await acquireLock(root, slug)
  try {
    const locked = await loadCheckpoint(root, slug)
    if (!locked) throw new Error(`Implementation state disappeared during repair for ${slug}`)
    await verifyContinuation(root, locked)
  } finally {
    await release()
  }
}

async function verifyContinuation(root: string, checkpoint: Checkpoint): Promise<void> {
  const { slug } = checkpoint
  if (!["failed", "stopped"].includes(checkpoint.phase))
    throw new Error(`Implementation is still active for ${slug}; stop it safely before repair`)
  const config = parseFactoryConfig(await readFactoryConfigText(root))
  const base = await revParse(root, "HEAD")
  if (
    checkpoint.base !== base ||
    checkpoint.baseBranch !== config.baseBranch ||
    (await currentBranch(root)) !== config.baseBranch
  )
    throw new Error(`Implementation cannot resume safely for ${slug}; repair its saved run first`)
  if (!(await statusClean(root)))
    throw new Error(
      "Implementation cannot continue with uncommitted user changes; preserve and commit them first",
    )
  const plan = await loadPlan(join(root, "docs", "plans", slug))
  await assertNoGitOperation(root)
  const checkouts = await recoveryCheckouts(root, plan, checkpoint, base)
  if (!(await checkoutsCurrent(root, checkouts)))
    throw new Error(
      `Implementation cannot resume safely for ${slug}; its preserved work needs repair`,
    )
  const issues = await planRecordIntegrityIssues(
    root,
    checkpoint.planDir,
    approvedPlanRef(checkpoint),
    checkpoint.planBranch,
  )
  if (issues.length)
    throw new Error(`Implementation records still need repair: ${issues.join("; ")}`)
}

/** Recover stale run baselines without starting workers or discarding preserved implementation. */
export async function recoverFactoryRun(directory: string, requested: string): Promise<string> {
  const root = await repositoryRoot(directory)
  const plan = await loadPlan(await resolvePlanDir(root, requested))
  if (plan.dir !== join(root, "docs", "plans", plan.slug)) {
    throw new Error("refused: recovery requires the published plan under docs/plans")
  }
  const release = await acquireLock(root, plan.slug)
  try {
    return await recoverLocked(root, plan)
  } finally {
    await release()
  }
}

async function recoverLocked(root: string, plan: Plan): Promise<string> {
  const checkpoint = await loadCheckpoint(root, plan.slug)
  if (!checkpoint) return `No saved run to recover for ${plan.slug}.`
  if (!["failed", "stopped"].includes(checkpoint.phase)) {
    throw new Error(`refused: recovery requires a failed or stopped run, not ${checkpoint.phase}`)
  }
  const config = parseFactoryConfig(await readFactoryConfigText(root))
  if (
    (await currentBranch(root)) !== config.baseBranch ||
    checkpoint.baseBranch !== config.baseBranch
  ) {
    throw new Error("refused: recovery must run on the saved, configured base branch")
  }
  if (
    (
      await gitOk(root, [
        "status",
        "--porcelain",
        "--",
        `docs/plans/${plan.slug}`,
        "docs/plans/STATUS.md",
      ])
    ).trim()
  )
    throw new Error("refused: recovery requires clean published plan records")
  await assertNoGitOperation(root)
  const base = await revParse(root, "HEAD")
  await gitOk(root, ["merge-base", "--is-ancestor", checkpoint.base, base])
  const checkouts = await recoveryCheckouts(root, plan, checkpoint, base)
  if (checkpoint.base === base && (await checkoutsCurrent(root, checkouts)))
    return `Saved baseline for ${plan.slug} is already current.`
  const backup = join(slugDir(root, plan.slug), `recovery-${crypto.randomUUID()}.json`)
  await writeFile(backup, `${JSON.stringify({ checkpoint, checkouts }, null, 2)}\n`, { flag: "wx" })
  // Preflight every merged tree before moving checkouts; both parents preserve history.
  await checkouts.reduce(async (previous, checkout) => {
    await previous
    await advanceCheckout(checkout, base, checkout.tree)
  }, Promise.resolve())
  const advanced = checkpoint.base !== base
  checkpoint.base = base
  if (advanced) {
    // A repaired baseline is a new approved contract: the previous integration
    // campaign's rounds and findings cannot judge it, so start a complete review.
    checkpoint.integration = undefined
    checkpoint.failureReason = undefined
  }
  await saveCheckpoint(root, checkpoint)
  return `Recovered ${plan.slug} at ${base}; preserved task progress and all prior commits; backup: ${backup}; implementation was not started.`
}

async function verifyProgress(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  heads: { base: string; integration: string },
): Promise<void> {
  const tasks = new Map(plan.tasks.map((task) => [task.id, task]))
  await Object.entries(checkpoint.tasks).reduce(async (previous, [id, progress]) => {
    await previous
    const task = tasks.get(id)
    if (!task) throw new Error(`refused: saved task ${id} is absent from the published plan`)
    if (progress.stage !== "done") return
    if (!progress.landingOid) {
      throw new Error(`refused: saved completion for ${id} has no landing OID`)
    }
    // Task acceptance lands on the integration branch, not the published base.
    // Publishing these statuses early would falsely release downstream plans.
    await gitOk(root, ["merge-base", "--is-ancestor", progress.landingOid, heads.integration])
  }, Promise.resolve())
  await plan.tasks
    .filter((task) => task.status === "done")
    .reduce(async (previous, task) => {
      await previous
      if (!task.mergedAs) throw new Error(`refused: completed task ${task.id} has no landing OID`)
      await gitOk(root, ["merge-base", "--is-ancestor", task.mergedAs, heads.base])
    }, Promise.resolve())
}

async function recoveryCheckouts(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  base: string,
): Promise<RecoveryCheckout[]> {
  const candidates = recoveryCheckoutPaths(root, plan, checkpoint)
  await assertOwnedCheckout(root, candidates[0]!)
  await verifyProgress(root, plan, checkpoint, {
    base,
    integration: await revParse(candidates[0]!.path, "HEAD"),
  })
  return candidates.reduce(
    async (previous, checkout) => {
      const checkouts = await previous
      await assertOwnedCheckout(root, checkout)
      const head = await revParse(checkout.path, "HEAD")
      const tree = await recoveryTree(root, head, base, { plan, checkpoint })
      checkouts.push({ ...checkout, head, tree })
      return checkouts
    },
    Promise.resolve([] as RecoveryCheckout[]),
  )
}

function recoveryCheckoutPaths(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
): Array<Pick<RecoveryCheckout, "path" | "branch">> {
  for (const id of Object.keys(checkpoint.tasks)) {
    if (!plan.tasks.some((task) => task.id === id)) {
      throw new Error(`refused: saved task ${id} is absent from the published plan`)
    }
  }
  const branch = `plan/${plan.slug}`
  const path = join(slugDir(root, plan.slug), "wt", "plan")
  if (
    checkpoint.planBranch !== branch ||
    checkpoint.integrationWorktree !== path ||
    checkpoint.planDir !== `docs/plans/${plan.slug}`
  ) {
    throw new Error("refused: saved integration checkout is outside factory ownership")
  }
  return [
    { path, branch },
    ...Object.entries(checkpoint.tasks)
      .filter(([, task]) => task.stage !== "done")
      .map(([id, task]) => {
        const expected = {
          path: join(slugDir(root, plan.slug), "wt", id),
          branch: `makina/${plan.slug}/${id}`,
        }
        if (task.worktree !== expected.path || task.branch !== expected.branch) {
          throw new Error(`refused: saved task ${id} is outside factory ownership`)
        }
        return expected
      }),
  ]
}

/** Refresh this plan's records, then merge base changes without landing preserved task work. */
async function recoveryTree(
  root: string,
  head: string,
  base: string,
  progress: { plan: Plan; checkpoint: Checkpoint },
): Promise<string> {
  const { plan, checkpoint } = progress
  // Recovery always refreshes records from the current published base unless an
  // owner-authorized amendment supplies a later approved revision.
  const approved = checkpoint.planApproved ?? base
  if (checkpoint.planApproved) {
    const drift = await planRecordIntegrityIssues(
      root,
      plan.relPath,
      base,
      `${checkpoint.planApproved}^`,
    )
    if (drift.length > 0) {
      throw new Error(
        `refused: published plan record changed after the approved amendment; reconcile it before recovery: ${drift.join("; ")}`,
      )
    }
  }
  const records = await revParse(root, `${approved}:docs/plans/${plan.slug}`)
  const aligned = await replaceTree(
    root,
    await revParse(root, `${head}^{tree}`),
    ["docs", "plans", plan.slug],
    records,
  )
  const parent = (
    await gitOk(root, [
      "commit-tree",
      aligned,
      "-p",
      head,
      "-m",
      "fix(factory): refresh recovery records",
    ])
  ).trim()
  const merged = (await gitOk(root, ["merge-tree", "--write-tree", parent, base]))
    .trim()
    .split("\n")[0]!
  const tree = await preserveRunNotes(root, { head, approved, tree: merged }, plan)
  const completed = plan.tasks.filter((task) => checkpoint.tasks[task.id]?.stage === "done")
  return completed.reduce(async (previous, task) => {
    const current = await previous
    const path = ["docs", "plans", plan.slug, "tasks", `${task.file}.md`]
    const text = await gitOk(root, ["show", `${approved}:${path.join("/")}`])
    const blob = await gitInput(
      root,
      ["hash-object", "-w", "--stdin"],
      withFrontmatter(text, {
        status: "done",
        merged_as: JSON.stringify(checkpoint.tasks[task.id]!.landingOid),
      }),
    )
    return replaceTree(root, current, path, blob)
  }, Promise.resolve(tree))
}

async function preserveRunNotes(
  root: string,
  revisions: { head: string; approved: string; tree: string },
  plan: Plan,
): Promise<string> {
  const path = ["docs", "plans", plan.slug, "STATUS.md"]
  const file = path.join("/")
  const approved = await gitOk(root, ["show", `${revisions.approved}:${file}`])
  const current = await gitOk(root, ["show", `${revisions.head}:${file}`])
  const text = repairedPlanDocument(file, approved, current)
  const blob = await gitInput(root, ["hash-object", "-w", "--stdin"], text)
  return replaceTree(root, revisions.tree, path, blob)
}

async function checkoutsCurrent(root: string, checkouts: RecoveryCheckout[]): Promise<boolean> {
  return (
    await Promise.all(
      checkouts.map(
        async (checkout) => checkout.tree === (await revParse(root, `${checkout.head}^{tree}`)),
      ),
    )
  ).every(Boolean)
}

async function replaceTree(
  root: string,
  tree: string,
  path: string[],
  replacement: string,
): Promise<string> {
  const entries = (await gitOk(root, ["ls-tree", "-z", tree])).split("\0").filter(Boolean)
  const name = path[0]!
  const index = entries.findIndex(
    (candidate) => candidate.slice(candidate.indexOf("\t") + 1) === name,
  )
  if (index < 0)
    throw new Error(`refused: preserved checkout has no plan record directory: ${name}`)
  const entry = entries[index]!
  if (path.length > 1 && !entry.startsWith("040000 tree "))
    throw new Error(`refused: plan record path is not a tree: ${name}`)
  if (
    path.length === 1 &&
    !entry.startsWith("040000 tree ") &&
    !entry.startsWith("100644 blob ") &&
    !entry.startsWith("100755 blob ")
  )
    throw new Error(`refused: plan record path has an unsafe mode: ${name}`)
  const oid =
    path.length === 1
      ? replacement
      : await replaceTree(root, entry.split("\t")[0]!.split(" ")[2]!, path.slice(1), replacement)
  entries[index] = `${entry.split(" ").slice(0, 2).join(" ")} ${oid}\t${name}`
  return gitInput(root, ["mktree", "-z"], `${entries.join("\0")}\0`)
}

function gitInput(root: string, args: string[], input: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      { cwd: root, timeout: TREE_REQUEST_TIMEOUT_MS },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout.trim())
      },
    )
    child.stdin?.end(input)
  })
}

async function assertOwnedCheckout(
  root: string,
  checkout: Pick<RecoveryCheckout, "path" | "branch">,
  allowIntegrationEdits = false,
): Promise<string | undefined> {
  const commonArgs = ["rev-parse", "--path-format=absolute", "--git-common-dir"]
  if (
    (await repositoryRoot(checkout.path)) !== checkout.path ||
    (await currentBranch(checkout.path)) !== checkout.branch ||
    (await gitOk(root, commonArgs)) !== (await gitOk(checkout.path, commonArgs))
  ) {
    throw new Error(
      `refused: checkout is missing, dirty, or outside factory ownership: ${checkout.path}`,
    )
  }
  await assertNoGitOperation(checkout.path)
  if (await statusClean(checkout.path)) return
  if (allowIntegrationEdits) return integrationEditsFingerprint(checkout.path)
  throw new Error(
    `refused: checkout is dirty and has no resumable integration edits: ${checkout.path}`,
  )
}

async function assertNoGitOperation(path: string): Promise<void> {
  await Promise.all(
    [
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-merge",
      "rebase-apply",
      "sequencer",
      "BISECT_LOG",
    ].map(async (marker) => {
      const markerPath = (
        await gitOk(path, ["rev-parse", "--path-format=absolute", "--git-path", marker])
      ).trim()
      const present = await stat(markerPath).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error
          return false
        },
      )
      if (present) throw new Error(`refused: unresolved Git operation in ${path}: ${marker}`)
    }),
  )
}

async function advanceCheckout(
  checkout: RecoveryCheckout,
  base: string,
  tree: string,
): Promise<void> {
  if (
    (await revParse(checkout.path, "HEAD")) !== checkout.head ||
    !(await statusClean(checkout.path))
  ) {
    throw new Error(`refused: checkout changed during recovery: ${checkout.path}`)
  }
  if ((await revParse(checkout.path, "HEAD^{tree}")) === tree) return
  const commit = (
    await gitOk(checkout.path, [
      "commit-tree",
      tree,
      "-p",
      checkout.head,
      "-p",
      base,
      "-m",
      "fix(factory): recover published plan baseline",
    ])
  ).trim()
  await gitOk(checkout.path, ["merge", "--ff-only", commit])
  if (
    (await revParse(checkout.path, "HEAD^{tree}")) !== tree ||
    !(await statusClean(checkout.path))
  ) {
    throw new Error(`recovery verification failed: ${checkout.path}`)
  }
}
