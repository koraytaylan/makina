import { execFile } from "node:child_process"
import { stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parse as parseYaml } from "yaml"
import { acquireLock, loadCheckpoint, saveCheckpoint, slugDir } from "./checkpoint.ts"
import { parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import {
  branchExists,
  commitAll,
  currentBranch,
  gitOk,
  repositoryRoot,
  revParse,
  statusClean,
} from "./git.ts"
import {
  integrationEditsFingerprint,
  integrationEditsSnapshot,
  PLAN_RECORDS_ROOT,
} from "./integrationEdits.ts"
import { isolatedCheckout } from "./lifecycle.ts"
import { frontmatterHeaderPattern, planDirectoryPattern } from "./patterns.ts"
import { loadPlan, withFrontmatter } from "./plan.ts"
import {
  approvedPlanRef,
  planRecordIntegrityIssues,
  repairedPlanDocument,
  restorePlanRecord,
} from "./planRecord.ts"
import { isAncestor } from "./repair.ts"
import { resolvePlanDir } from "./resolvePlanDir.ts"
import type { Checkpoint, FactoryConfig, Plan, Task } from "./types.ts"

type CheckoutPath = Pick<RecoveryCheckout, "path" | "branch">

interface RecoveryCheckout {
  path: string
  branch: string
  head: string
  tree: string
}

/** What ordinary-resume admission loaded and proved, reusable within one synchronous step. */
interface RunAdmission {
  checkpoint?: Checkpoint
  /** The base checkout's HEAD when admission ran. */
  base: string
  /** Owned checkouts in recovery order; the integration checkout is first. */
  checkouts: CheckoutPath[]
  /** Overlay fingerprints (undefined when clean) of every checkout that exists. */
  overlays: Map<string, string | undefined>
}

/** Checkout-independent approved inputs shared by every recovered checkout tree. */
interface RecoveryContext {
  /** Path components of this plan's record directory. */
  recordPath: string[]
  /** Tree of the approved record directory. */
  records: string
  /** Approved STATUS.md text before preserving a checkout's run notes. */
  status: string
  /** Approved done-task packet blobs carrying host landing evidence, keyed by file name. */
  completed: Map<string, string>
}

interface TreeEntry {
  mode: string
  type: string
  oid: string
  name: string
}

interface TreeEdit {
  type: "blob" | "tree"
  oid: string
}

/** Every Git marker of an operation that would make an owned checkout unsafe to judge or move. */
const GIT_OPERATION_MARKERS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
  "sequencer",
  "BISECT_LOG",
] as const

const TREE_REQUEST_TIMEOUT_MS = 10_000
const MAX_TREE_OUTPUT_BYTES = 67_108_864
const TREE_MODE = "040000"
const BLOB_MODE = "100644"
const EXECUTABLE_BLOB_MODE = "100755"

/** An ephemeral readiness view backed by owned integration history, never published completion. */
export async function verifiedExecutionBaseline(
  root: string,
  plan: Plan,
  config: FactoryConfig,
): Promise<{ plan: Plan; ref: string; approvalRef: string; unchanged: () => Promise<void> }> {
  const admission = await verifyFactoryRunAdmission(root, plan, config)
  const { checkpoint, base } = admission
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
  const checkout = admission.checkouts[0]!
  const overlay = await integrationOverlay(root, plan, admission)
  const integration = await revParse(checkout.path, "HEAD")
  await verifyProgress(root, plan, checkpoint, { base, integration })
  const approved = approvedPlanRef(checkpoint)
  // Every read below is pinned to the admitted integration OID, never the movable branch name.
  const issues = await planRecordIntegrityIssues(root, checkpoint.planDir, approved, integration)
  // Startup already repairs committed derived-record drift; prove that exact projection without moving a branch.
  const ref = issues.length
    ? await projectedExecutionRef(root, plan, checkpoint, integration)
    : integration
  const integrated = issues.length
    ? undefined
    : await loadIntegratedPlan(root, checkout.path, checkpoint.planDir, {
        integration,
        dirty: await planRecordDirty(checkout.path),
      })
  return {
    plan: executionProgressPlan(plan, checkpoint, integrated),
    ref,
    approvalRef: base,
    unchanged: async () => {
      // Re-load and re-verify everything: this proves nothing changed after admission.
      await assertBaselineCheckout(root, config.baseBranch, base)
      if (
        (await revParse(checkout.path, "HEAD")) !== integration ||
        JSON.stringify(await loadCheckpoint(root, plan.slug)) !== JSON.stringify(checkpoint)
      )
        throw new Error("Saved execution baseline changed during readiness proof")
      const current = await verifyFactoryRunAdmission(root, plan, config)
      if ((await integrationOverlay(root, plan, current)) !== overlay)
        throw new Error("Interrupted integration edits changed during readiness proof")
    },
  }
}

/** The admitted integration overlay, refusing a missing integration checkout explicitly. */
function integrationOverlay(
  root: string,
  plan: Plan,
  admission: RunAdmission,
): Promise<string | undefined> {
  const checkout = admission.checkouts[0]!
  if (admission.overlays.has(checkout.path))
    return Promise.resolve(admission.overlays.get(checkout.path))
  // Admission skips absent checkouts; the integration checkout must exist here.
  return assertOwnedCheckout(
    root,
    checkout,
    resumableIntegrationEdits(plan, admission.checkpoint!, checkout),
  )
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
 * Read saved task records from the admitted integration commit when a lost fixer
 * left unauthorized plan-record edits. Read-only admission must judge the
 * committed record, never the dirty overlay that the host will discard under
 * its lock, and pins the read to the OID it admitted rather than the branch.
 */
function loadIntegratedPlan(
  root: string,
  checkout: string,
  planDir: string,
  committed: { integration: string; dirty: boolean },
): Promise<Plan> {
  if (!committed.dirty) return loadPlan(join(checkout, planDir))
  return isolatedCheckout(root, committed.integration, (directory) =>
    loadPlan(join(directory, planDir)),
  )
}

function executionProgressPlan(plan: Plan, checkpoint: Checkpoint, integrated?: Plan): Plan {
  const records = new Map(integrated?.tasks.map((task) => [task.id, task]))
  const tasks = plan.tasks.map((task) => {
    const progress = checkpoint.tasks[task.id]
    if (progress?.stage !== "done") return task
    const record = records.get(task.id)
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
  const context = await recoveryContext(root, checkpoint.base, plan, checkpoint)
  const tree = await recoveryTree(root, head, checkpoint.base, context)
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

/**
 * Refuse stale baselines or hijacked checkouts before ordinary resume can mutate saved work.
 * Absent checkouts are tolerated because the factory reattaches them on resume.
 * @returns What admission loaded, so one synchronous step need not repeat it.
 */
export async function verifyFactoryRunAdmission(
  root: string,
  plan: Plan,
  config: FactoryConfig,
): Promise<RunAdmission> {
  await assertNoGitOperation(root)
  const checkpoint = await loadCheckpoint(root, plan.slug)
  const base = await revParse(root, "HEAD")
  const overlays = new Map<string, string | undefined>()
  if (!checkpoint || checkpoint.phase === "landed")
    return { checkpoint, base, checkouts: [], overlays }
  if (checkpoint.base !== base || checkpoint.baseBranch !== config.baseBranch) {
    throw new Error(
      `Implementation cannot resume safely for ${plan.slug}; repair its saved run first`,
    )
  }
  const checkouts = recoveryCheckoutPaths(root, plan, checkpoint)
  await checkouts.reduce(async (previous, checkout) => {
    await previous
    if (!(await pathPresent(checkout.path))) return
    overlays.set(
      checkout.path,
      await assertOwnedCheckout(
        root,
        checkout,
        resumableIntegrationEdits(plan, checkpoint, checkout),
      ),
    )
  }, Promise.resolve())
  return { checkpoint, base, checkouts, overlays }
}

function resumableIntegrationEdits(
  plan: Plan,
  checkpoint: Checkpoint,
  checkout: CheckoutPath,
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

/**
 * Under the factory run lock, commit interrupted integration edits as UNACCEPTED
 * Git history before fresh gates/review; the saved checkpoint is not changed.
 */
export async function preserveIntegrationEdits(
  root: string,
  plan: Plan,
  config: FactoryConfig,
  log?: (message: string) => void,
): Promise<string | undefined> {
  const admission = await verifyFactoryRunAdmission(root, plan, config)
  const { checkpoint } = admission
  if (!checkpoint || checkpoint.phase === "landed") return
  await assertBaselineCheckout(root, config.baseBranch, checkpoint.base)
  const checkout = admission.checkouts[0]!
  const overlay = await integrationOverlay(root, plan, admission)
  if (!overlay) return
  await verifyProgress(root, plan, checkpoint, {
    base: checkpoint.base,
    integration: await revParse(checkout.path, "HEAD"),
  })
  if ((await integrationEditsFingerprint(checkout.path)) !== overlay)
    throw new Error("Interrupted integration edits changed before preserving")
  if (await discardProtectedPlanEdits(checkout.path))
    log?.(
      `Discarded unauthorized plan-record edits in ${checkout.path}; the committed approved record is unchanged`,
    )
  if (await statusClean(checkout.path)) return
  const snapshot = await integrationEditsSnapshot(checkout.path)
  await preserveIntegrationIndex(checkout, snapshot)
  // A staged-only overlay is already complete in the staging commit.
  if (await statusClean(checkout.path)) return revParse(checkout.path, "HEAD")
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
async function preserveIntegrationIndex(checkout: CheckoutPath, snapshot: string): Promise<void> {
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
    throw new Error("Interrupted integration index changed before preserving")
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
  const { checkouts, overlay } = await recoveryCheckouts(root, plan, checkpoint, {
    base,
    mode: "verify",
  })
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
  // Pin resumable interrupted edits across the whole read-only proof.
  const integration = checkouts[0]!
  if (
    (await assertOwnedCheckout(
      root,
      integration,
      resumableIntegrationEdits(plan, checkpoint, integration),
    )) !== overlay
  )
    throw new Error("Interrupted integration edits changed during repair verification")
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

/**
 * Advance every owned checkout onto the current base under the run lock. The
 * `recovery-<uuid>.json` backup is deliberately kept: it is the pre-recovery
 * evidence named in the returned report.
 */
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
  if (!(await isAncestor(root, checkpoint.base, base)))
    throw new Error(
      `refused: saved base ${checkpoint.base} is no longer an ancestor of HEAD ${base}`,
    )
  const { checkouts } = await recoveryCheckouts(root, plan, checkpoint, { base, mode: "recover" })
  if (checkpoint.base === base && (await checkoutsCurrent(root, checkouts)))
    return `Saved baseline for ${plan.slug} is already current.`
  const backup = join(slugDir(root, plan.slug), `recovery-${crypto.randomUUID()}.json`)
  await writeFile(backup, `${JSON.stringify({ checkpoint, checkouts }, null, 2)}\n`, { flag: "wx" })
  // recoveryCheckouts already built and preflighted every merged tree; advance each
  // checkout in turn, keeping both its head and the base as parents to preserve history.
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
    if (!(await isAncestor(root, progress.landingOid, heads.integration)))
      throw new Error(
        `refused: landing ${progress.landingOid} of task ${id} is not on the integration branch`,
      )
  }, Promise.resolve())
  await plan.tasks
    .filter((task) => task.status === "done")
    .reduce(async (previous, task) => {
      await previous
      if (!task.mergedAs) throw new Error(`refused: completed task ${task.id} has no landing OID`)
      if (!(await isAncestor(root, task.mergedAs, heads.base)))
        throw new Error(
          `refused: landing ${task.mergedAs} of completed task ${task.id} is not on the base`,
        )
    }, Promise.resolve())
}

/**
 * Prove ownership of every saved checkout and build its recovered tree. In
 * "verify" mode a resumable integration overlay is pinned and a missing task
 * worktree is judged from its preserved branch; in "recover" mode the overlay
 * refuses recovery and a missing task worktree is reattached to its branch.
 */
async function recoveryCheckouts(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  options: { base: string; mode: "verify" | "recover" },
): Promise<{ checkouts: RecoveryCheckout[]; overlay?: string }> {
  const { base, mode } = options
  const [integration, ...pending] = recoveryCheckoutPaths(root, plan, checkpoint)
  const overlay = await assertOwnedCheckout(
    root,
    integration!,
    resumableIntegrationEdits(plan, checkpoint, integration!),
  )
  if (overlay !== undefined && mode === "recover")
    throw new Error(
      `refused: ${integration!.path} holds resumable interrupted integration edits; resume implementation to preserve them before recovery`,
    )
  const integrationHead = await revParse(integration!.path, "HEAD")
  await verifyProgress(root, plan, checkpoint, { base, integration: integrationHead })
  const tasks = new Map(plan.tasks.map((task) => [task.id, task]))
  const ids = Object.entries(checkpoint.tasks)
    .filter(([, task]) => task.stage !== "done")
    .map(([id]) => id)
  const heads = await pending.reduce(
    async (previous, checkout, index) => {
      const collected = await previous
      const task = tasks.get(ids[index]!)!
      await assertTaskNotLanded(root, checkpoint, task, integrationHead)
      const head = await pendingCheckoutHead(root, checkout, mode)
      if (head !== undefined) collected.push({ ...checkout, head })
      return collected
    },
    Promise.resolve([{ ...integration!, head: integrationHead }]),
  )
  const context = await recoveryContext(root, base, plan, checkpoint)
  const checkouts = await heads.reduce(
    async (previous, checkout) => {
      const collected = await previous
      collected.push({ ...checkout, tree: await recoveryTree(root, checkout.head, base, context) })
      return collected
    },
    Promise.resolve([] as RecoveryCheckout[]),
  )
  return { checkouts, overlay }
}

/**
 * Resolve a pending task checkout's preserved head. A worktree lost in a crash
 * window is judged from (or, when recovering, reattached to) its owned branch;
 * without a branch there is no preserved work and the factory restarts the task.
 */
async function pendingCheckoutHead(
  root: string,
  checkout: CheckoutPath,
  mode: "verify" | "recover",
): Promise<string | undefined> {
  if (!(await pathPresent(checkout.path))) {
    await assertWorktreeUnregistered(root, checkout)
    if (!(await branchExists(root, checkout.branch))) return
    if (mode === "verify") return revParse(root, `refs/heads/${checkout.branch}`)
    // The run lock is held, so no factory worker registers worktrees for this plan concurrently.
    await gitOk(root, ["worktree", "add", checkout.path, checkout.branch])
  }
  await assertOwnedCheckout(root, checkout)
  return revParse(checkout.path, "HEAD")
}

/** A missing task checkout must not still be registered, nor its branch checked out elsewhere. */
async function assertWorktreeUnregistered(root: string, checkout: CheckoutPath): Promise<void> {
  const listing = await gitOk(root, ["worktree", "list", "--porcelain", "-z"])
  const fields = listing.split("\0")
  if (fields.includes(`worktree ${checkout.path}`))
    throw new Error(
      `refused: checkout is missing but still registered with Git; prune the stale worktree before repair: ${checkout.path}`,
    )
  if (fields.includes(`branch refs/heads/${checkout.branch}`))
    throw new Error(
      `refused: owned branch ${checkout.branch} is checked out outside its factory checkout`,
    )
}

/**
 * Landing records a task done on the integration branch before saving its
 * completion; a crash between them leaves landing evidence the host never
 * verified. Fail closed rather than restarting or silently skipping that task.
 */
async function assertTaskNotLanded(
  root: string,
  checkpoint: Checkpoint,
  task: Task,
  integrationHead: string,
): Promise<void> {
  const file = `${checkpoint.planDir}/tasks/${task.file}.md`
  if (!(await gitOk(root, ["ls-tree", integrationHead, "--", file])).trim()) return
  const header = frontmatterHeaderPattern.exec(
    await gitOk(root, ["show", `${integrationHead}:${file}`]),
  )
  if (recordedStatus(header?.groups?.frontmatter) === "done")
    throw new Error(
      `refused: task ${task.id} is recorded as landed on ${checkpoint.planBranch} but its saved completion is missing; the landing cannot be verified`,
    )
}

/** Read a record's status; malformed frontmatter carries no landing evidence. */
function recordedStatus(frontmatter: string | undefined): unknown {
  let status: unknown
  try {
    status = frontmatter && (parseYaml(frontmatter) as { status?: unknown } | null)?.status
  } catch {
    status = undefined
  }
  return status
}

function recoveryCheckoutPaths(root: string, plan: Plan, checkpoint: Checkpoint): CheckoutPath[] {
  const ids = new Set(plan.tasks.map((task) => task.id))
  for (const id of Object.keys(checkpoint.tasks)) {
    if (!ids.has(id)) {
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

/** Gather the approved inputs once per recovery; only merging and run notes depend on a checkout. */
async function recoveryContext(
  root: string,
  base: string,
  plan: Plan,
  checkpoint: Checkpoint,
): Promise<RecoveryContext> {
  // Recovery always refreshes records from the current published base unless an
  // owner-authorized amendment supplies a later approved revision.
  const approved = checkpoint.planApproved ?? base
  if (checkpoint.planApproved) {
    const drift = await planRecordIntegrityIssues(
      root,
      checkpoint.planDir,
      base,
      `${checkpoint.planApproved}^`,
    )
    if (drift.length > 0) {
      throw new Error(
        `refused: published plan record changed after the approved amendment; reconcile it before recovery: ${drift.join("; ")}`,
      )
    }
  }
  const recordPath = [...PLAN_RECORDS_ROOT.split("/"), plan.slug]
  const directory = recordPath.join("/")
  const completed = await plan.tasks
    .filter((task) => checkpoint.tasks[task.id]?.stage === "done")
    .reduce(async (previous, task) => {
      const blobs = await previous
      const name = `${task.file}.md`
      const text = await gitOk(root, ["show", `${approved}:${directory}/tasks/${name}`])
      const document = withFrontmatter(text, {
        status: "done",
        merged_as: JSON.stringify(checkpoint.tasks[task.id]!.landingOid),
      })
      blobs.set(name, await gitOkWithInput(root, ["hash-object", "-w", "--stdin"], document))
      return blobs
    }, Promise.resolve(new Map<string, string>()))
  return {
    recordPath,
    records: await revParse(root, `${approved}:${directory}`),
    status: await gitOk(root, ["show", `${approved}:${directory}/STATUS.md`]),
    completed,
  }
}

/** Refresh this plan's records, then merge base changes without landing preserved task work. */
async function recoveryTree(
  root: string,
  head: string,
  base: string,
  context: RecoveryContext,
): Promise<string> {
  const { recordPath } = context
  const aligned = await editTree(
    root,
    await revParse(root, `${head}^{tree}`),
    recordPath.slice(0, -1),
    new Map([[recordPath.at(-1)!, { type: "tree", oid: context.records }]]),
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
  const notes = await runNotesBlob(root, head, context)
  const tree = await editTree(
    root,
    merged,
    recordPath,
    new Map([["STATUS.md", { type: "blob", oid: notes }]]),
  )
  if (context.completed.size === 0) return tree
  const done = new Map(
    [...context.completed].map(([name, oid]): [string, TreeEdit] => [name, { type: "blob", oid }]),
  )
  return editTree(root, tree, [...recordPath, "tasks"], done)
}

/** Keep the checkout's own factory run notes on top of the approved STATUS.md. */
async function runNotesBlob(root: string, head: string, context: RecoveryContext): Promise<string> {
  const file = [...context.recordPath, "STATUS.md"].join("/")
  const present = (await gitOk(root, ["ls-tree", head, "--", file])).trim() !== ""
  const current = present ? await gitOk(root, ["show", `${head}:${file}`]) : undefined
  const text = repairedPlanDocument(file, context.status, current)
  return gitOkWithInput(root, ["hash-object", "-w", "--stdin"], text)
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

/**
 * Apply `edits` to the directory at `path` inside `tree`, rebuilding each parent.
 * Missing directories are created (a deleted record is restored), but an
 * existing non-tree path component or an unsafe entry mode is refused.
 */
async function editTree(
  root: string,
  tree: string | undefined,
  path: string[],
  edits: Map<string, TreeEdit>,
): Promise<string> {
  const entries = tree ? await treeEntries(root, tree) : []
  if (path.length === 0) return writeTree(root, applyTreeEdits(entries, edits))
  const [name, ...rest] = path as [string, ...string[]]
  const existing = entries.find((entry) => entry.name === name)
  if (existing && existing.mode !== TREE_MODE)
    throw new Error(`refused: plan record path is not a tree: ${name}`)
  const oid = await editTree(root, existing?.oid, rest, edits)
  return writeTree(root, applyTreeEdits(entries, new Map([[name, { type: "tree", oid }]])))
}

function applyTreeEdits(entries: TreeEntry[], edits: Map<string, TreeEdit>): TreeEntry[] {
  const result = [...entries]
  for (const [name, edit] of edits) {
    const index = result.findIndex((candidate) => candidate.name === name)
    if (index < 0) {
      result.push({ mode: edit.type === "tree" ? TREE_MODE : BLOB_MODE, ...edit, name })
      continue
    }
    const entry = result[index]!
    if (edit.type === "tree" && entry.mode !== TREE_MODE)
      throw new Error(`refused: plan record path is not a tree: ${name}`)
    if (edit.type === "blob" && entry.mode !== BLOB_MODE && entry.mode !== EXECUTABLE_BLOB_MODE)
      throw new Error(`refused: plan record path has an unsafe mode: ${name}`)
    result[index] = { ...entry, oid: edit.oid }
  }
  return result
}

async function treeEntries(root: string, tree: string): Promise<TreeEntry[]> {
  return (await gitOk(root, ["ls-tree", "-z", tree]))
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t")
      const [mode, type, oid] = line.slice(0, tab).split(" ") as [string, string, string]
      return { mode, type, oid, name: line.slice(tab + 1) }
    })
}

/** `git mktree` sorts entries itself, so appended entries need no ordering. */
function writeTree(root: string, entries: TreeEntry[]): Promise<string> {
  const input = entries.map((entry) => `${entry.mode} ${entry.type} ${entry.oid}\t${entry.name}\0`)
  return gitOkWithInput(root, ["mktree", "-z"], input.join(""))
}

/**
 * Run Git with `input` on stdin and return trimmed stdout. Git exiting before
 * reading all input (EPIPE) never crashes the host; its exit status and
 * diagnostics decide the result, and a bounded timeout keeps tree writes finite.
 * @throws {Error} On a non-zero exit, timeout, oversized output or spawn failure.
 */
export function gitOkWithInput(
  cwd: string,
  args: string[],
  input: string,
  timeoutMs = TREE_REQUEST_TIMEOUT_MS,
): Promise<string> {
  const command = `git ${args.join(" ")}`
  return new Promise<string>((resolve, reject) => {
    let inputError: NodeJS.ErrnoException | undefined
    const child = execFile(
      "git",
      args,
      { cwd, timeout: timeoutMs, maxBuffer: MAX_TREE_OUTPUT_BYTES },
      (error, stdout, stderr) => {
        const failure = inputCommandFailure(command, cwd, timeoutMs, {
          error,
          inputError,
          output: String(stderr).trim() || String(stdout).trim(),
        })
        if (failure) reject(failure)
        else resolve(String(stdout).trim())
      },
    )
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      inputError = error
    })
    child.stdin?.end(input)
  })
}

/** Classify a stdin-fed Git command's outcome; undefined means success. */
function inputCommandFailure(
  command: string,
  cwd: string,
  timeoutMs: number,
  outcome: { error: Error | null; inputError?: NodeJS.ErrnoException; output: string },
): Error | undefined {
  const { error, inputError } = outcome
  if (!error) {
    // EPIPE only means Git finished without reading everything; its exit status decides.
    if (inputError && inputError.code !== "EPIPE")
      return new Error(`${command} could not read its input in ${cwd}: ${inputError.message}`)
    return
  }
  // Numeric codes are exits; string codes are spawn or output-limit failures.
  const { code, killed } = error as { killed?: boolean; code?: unknown }
  if (typeof code === "number") return new Error(`${command} failed in ${cwd}: ${outcome.output}`)
  if (typeof code !== "string" && killed)
    return new Error(`${command} timed out after ${timeoutMs}ms in ${cwd}`)
  return error
}

function pathPresent(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return false
    },
  )
}

async function assertOwnedCheckout(
  root: string,
  checkout: CheckoutPath,
  allowIntegrationEdits = false,
): Promise<string | undefined> {
  if (!(await pathPresent(checkout.path)))
    throw new Error(`refused: checkout is missing: ${checkout.path}`)
  const commonArgs = ["rev-parse", "--path-format=absolute", "--git-common-dir"]
  if (
    (await repositoryRoot(checkout.path)) !== checkout.path ||
    (await currentBranch(checkout.path)) !== checkout.branch ||
    (await gitOk(root, commonArgs)) !== (await gitOk(checkout.path, commonArgs))
  ) {
    throw new Error(`refused: checkout is outside factory ownership: ${checkout.path}`)
  }
  await assertNoGitOperation(checkout.path)
  if (await statusClean(checkout.path)) return
  if (allowIntegrationEdits) return integrationEditsFingerprint(checkout.path)
  throw new Error(
    `refused: checkout is dirty and has no resumable integration edits: ${checkout.path}`,
  )
}

async function assertNoGitOperation(path: string): Promise<void> {
  // One rev-parse prints every marker path, one per line, in argument order.
  const paths = (
    await gitOk(path, [
      "rev-parse",
      "--path-format=absolute",
      ...GIT_OPERATION_MARKERS.flatMap((name) => ["--git-path", name]),
    ])
  )
    .trimEnd()
    .split("\n")
  if (paths.length !== GIT_OPERATION_MARKERS.length)
    throw new Error(`refused: cannot resolve Git operation markers in ${path}`)
  const present = await Promise.all(paths.map(pathPresent))
  const marker = GIT_OPERATION_MARKERS.find((_, index) => present[index])
  if (marker) throw new Error(`refused: unresolved Git operation in ${path}: ${marker}`)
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
