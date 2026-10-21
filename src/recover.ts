import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  acquireLock,
  integrationCheckout,
  loadCheckpoint,
  saveCheckpoint,
  slugDir,
  taskCheckout,
} from "./checkpoint.ts"
import { loadFactoryConfig } from "./config.ts"
import { pathPresent } from "./fsPath.ts"
import {
  branchExists,
  commitAll,
  commitTree,
  currentBranch,
  git,
  gitCommonDir,
  gitOk,
  gitOkWithInput,
  isAncestor,
  repositoryRoot,
  revParse,
  serializedWorktree,
  statusClean,
} from "./git.ts"
import {
  integrationEditsFingerprint,
  integrationEditsSnapshot,
  planRecordsStatus,
  protectedPlanRecordsDirty,
} from "./integrationEdits.ts"
import { isolatedCheckout } from "./lifecycle.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { landedTaskUpdates, loadPlan, withFrontmatter } from "./plan.ts"
import {
  PLAN_RECORDS_ROOT,
  PLAN_ROLLUP_RECORD,
  PLAN_STATUS_DOCUMENT,
  planDirPath,
  planRecordDir,
  requirePublishedPlan,
  TASK_PACKETS_DIRECTORY,
  taskPacketName,
  taskPacketRelPath,
} from "./planPaths.ts"
import {
  approvedPlanRef,
  planRecordIntegrityIssues,
  repairedPlanDocument,
  restorePlanRecord,
} from "./planRecord.ts"
import { verifiedCommittedLanding } from "./repair.ts"
import { resolvePlanDir } from "./resolvePlanDir.ts"
import { forEachSequentially, mapSequentially } from "./sequential.ts"
import type { Checkpoint, FactoryConfig, Plan, Task } from "./types.ts"

type CheckoutPath = Pick<RecoveryCheckout, "path" | "branch">

/** A pending task's owned checkout, carrying the published task it was derived from. */
interface PendingCheckoutPath {
  task: Task
  checkout: CheckoutPath
}

/** Every checkout a saved run owns: its integration checkout and each pending task's checkout. */
interface RunCheckoutPaths {
  integration: CheckoutPath
  pending: PendingCheckoutPath[]
}

/** Checkpoint phases whose saved run is settled, so its work may be recovered or resumed. */
const RECOVERABLE_PHASES: readonly Checkpoint["phase"][] = ["failed", "stopped"]

/** Whether a saved run has settled in a phase that admits recovery or resumed integration edits. */
function recoverablePhase(checkpoint: Checkpoint): boolean {
  return RECOVERABLE_PHASES.includes(checkpoint.phase)
}

interface RecoveryCheckout {
  path: string
  branch: string
  head: string
  tree: string
}

/**
 * What ordinary-resume admission loaded and proved, reusable within one admission pass; callers
 * re-verify (overlay fingerprint or `unchanged()`) before acting on it.
 */
type RunAdmission = {
  /** The base checkout's HEAD when admission ran. */
  base: string
} & ({ checkpoint?: Checkpoint; integration?: undefined; overlay?: undefined } | UnlandedAdmission)

/** Admission of an unlanded saved run, which owns an integration checkout. */
interface UnlandedAdmission {
  checkpoint: Checkpoint
  /** The integration checkout; every pending-task checkout was also proved owned and clean. */
  integration: CheckoutPath
  /** The integration overlay fingerprint (undefined when clean), present only when the checkout existed. */
  overlay?: { value: string | undefined }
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
  const { base } = admission
  if (!admission.integration)
    return {
      plan,
      ref: base,
      approvalRef: base,
      unchanged: async () => {
        await assertBaselineCheckout(root, config.baseBranch, base, "during readiness proof")
        if (
          JSON.stringify(await loadCheckpoint(root, plan.slug)) !==
          JSON.stringify(admission.checkpoint)
        )
          throw new Error("Execution baseline changed during readiness proof")
      },
    }
  const { checkpoint, integration: checkout } = admission
  const overlay = await integrationOverlay(root, plan, admission)
  const integration = await admittedIntegrationHead(root, checkout, checkpoint.base)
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
        // An absent checkout has no working records; read the admitted commit's instead.
        fromCommit:
          !(await pathPresent(checkout.path)) || (await protectedPlanRecordsDirty(checkout.path)),
      })
  return {
    plan: executionProgressPlan(plan, checkpoint, integrated),
    ref,
    approvalRef: base,
    unchanged: async () => {
      // Re-load and re-verify everything: this proves nothing changed after admission.
      await assertBaselineCheckout(root, config.baseBranch, base, "during readiness proof")
      if (
        (await admittedIntegrationHead(root, checkout, checkpoint.base)) !== integration ||
        JSON.stringify(await loadCheckpoint(root, plan.slug)) !== JSON.stringify(checkpoint)
      )
        throw new Error("Saved execution baseline changed during readiness proof")
      const current = await verifyFactoryRunAdmission(root, plan, config)
      if (!current.integration || (await integrationOverlay(root, plan, current)) !== overlay)
        throw new Error("Interrupted integration edits changed during readiness proof")
    },
  }
}

/**
 * The admitted integration overlay. An absent integration checkout holds no
 * overlay: resume reattaches it to its plan branch or creates it from the
 * pinned base. A missing checkout Git still registers, or whose branch is
 * checked out elsewhere, is refused; a checkout that appeared after admission
 * is judged afresh.
 */
async function integrationOverlay(
  root: string,
  plan: Plan,
  admission: UnlandedAdmission,
): Promise<string | undefined> {
  const checkout = admission.integration
  if (admission.overlay) return admission.overlay.value
  if (!(await pathPresent(checkout.path))) {
    await assertWorktreeUnregistered(root, checkout)
    return undefined
  }
  return assertOwnedCheckout(
    root,
    checkout,
    resumableIntegrationEdits(plan, admission.checkpoint, checkout),
  )
}

/**
 * The integration head a read-only judgement pins: the checkout's HEAD when it
 * exists, otherwise its preserved plan branch (which resume reattaches),
 * otherwise the pinned base (from which resume creates the branch). A missing
 * checkout Git still registers, or whose branch is checked out elsewhere, is refused.
 */
async function admittedIntegrationHead(
  root: string,
  checkout: CheckoutPath,
  pinnedBase: string,
): Promise<string> {
  if (await pathPresent(checkout.path)) return revParse(checkout.path, "HEAD")
  await assertWorktreeUnregistered(root, checkout)
  return (await branchExists(root, checkout.branch))
    ? revParse(root, `refs/heads/${checkout.branch}`)
    : pinnedBase
}

/**
 * Read saved task records from the admitted integration commit when a lost fixer
 * left unauthorized plan-record edits, or when the integration checkout is absent.
 * Read-only admission must judge the committed record, never the dirty overlay
 * that the host will discard under its lock, and pins the read to the OID it
 * admitted rather than the branch.
 */
function loadIntegratedPlan(
  root: string,
  checkout: string,
  planDir: string,
  committed: { integration: string; fromCommit: boolean },
): Promise<Plan> {
  if (!committed.fromCommit) return loadPlan(join(checkout, planDir))
  return isolatedCheckout(
    root,
    committed.integration,
    (directory) => loadPlan(join(directory, planDir)),
    { scope: "integrated plan load" },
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
  const context = await recoveryContext(root, plan, checkpoint, { base: checkpoint.base })
  const tree = await recoveryTree(
    root,
    { head, label: "the integration head" },
    checkpoint.base,
    context,
  )
  return commitTree(root, tree, [head], "chore: disposable execution-record projection")
}

/**
 * Fail closed unless the base checkout still sits clean on the expected branch and head.
 * @param when Names the phase being guarded, so a stop reports its actual cause.
 */
async function assertBaselineCheckout(
  root: string,
  branch: string,
  head: string,
  when: string,
): Promise<void> {
  if (
    (await revParse(root, "HEAD")) !== head ||
    (await currentBranch(root)) !== branch ||
    !(await statusClean(root))
  )
    throw new Error(`Execution baseline checkout changed ${when}`)
}

/**
 * Refuse stale baselines or hijacked checkouts before ordinary resume can mutate saved work.
 * Absent checkouts are tolerated here because the factory reattaches them on resume: the
 * integration checkout to its plan branch, or created from the pinned base when no branch
 * exists, enforcing base ancestry there; callers that read an absent integration checkout
 * judge its branch or the pinned base instead and refuse a stale Git registration.
 * @returns What admission loaded, so the same admission pass need not reload it; callers must
 * re-verify before acting on it.
 */
export async function verifyFactoryRunAdmission(
  root: string,
  plan: Plan,
  config: FactoryConfig,
): Promise<RunAdmission> {
  await assertNoGitOperation(root)
  const checkpoint = await loadCheckpoint(root, plan.slug)
  const base = await revParse(root, "HEAD")
  if (!checkpoint || checkpoint.phase === "landed") return { checkpoint, base }
  if (checkpoint.base !== base || checkpoint.baseBranch !== config.baseBranch) {
    throw new Error(
      `Implementation cannot resume safely for ${plan.slug}; repair its saved run first`,
    )
  }
  const { integration, pending } = recoveryCheckoutPaths(root, plan, checkpoint)
  let overlay: UnlandedAdmission["overlay"]
  await forEachSequentially(
    [integration, ...pending.map((entry) => entry.checkout)],
    async (checkout) => {
      if (!(await pathPresent(checkout.path))) return
      const value = await assertOwnedCheckout(
        root,
        checkout,
        resumableIntegrationEdits(plan, checkpoint, checkout),
      )
      // Pending checkouts only prove ownership and cleanliness; only the integration overlay is kept.
      if (checkout === integration) overlay = { value }
    },
  )
  return { checkpoint, base, integration, overlay }
}

function resumableIntegrationEdits(
  plan: Plan,
  checkpoint: Checkpoint,
  checkout: CheckoutPath,
): boolean {
  return (
    recoverablePhase(checkpoint) &&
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
  if (!admission.integration) return
  const { checkpoint } = admission
  await assertBaselineCheckout(
    root,
    config.baseBranch,
    checkpoint.base,
    "before preserving interrupted integration edits",
  )
  const checkout = admission.integration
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
  if (!(await protectedPlanRecordsDirty(checkout))) return false
  await restorePlanRecord(checkout, PLAN_RECORDS_ROOT)
  return true
}

/** Retain staged-only bytes in ancestry before staging the final working tree; a crash leaves both recoverable. */
async function preserveIntegrationIndex(checkout: CheckoutPath, snapshot: string): Promise<void> {
  const head = await revParse(checkout.path, "HEAD")
  const tree = (await gitOk(checkout.path, ["write-tree"])).trim()
  if (tree === (await revParse(checkout.path, "HEAD^{tree}"))) return
  const staged = await commitTree(
    checkout.path,
    tree,
    [head],
    "chore: preserve unaccepted integration staging",
  )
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
    // The run may have landed while this proof waited for the lock; same rule as above.
    if (locked.phase === "landed") return
    await verifyContinuation(root, locked)
  } finally {
    await release()
  }
}

async function verifyContinuation(root: string, checkpoint: Checkpoint): Promise<void> {
  const { slug } = checkpoint
  if (!recoverablePhase(checkpoint))
    throw new Error(`Implementation is still active for ${slug}; stop it safely before repair`)
  const config = await loadFactoryConfig(root)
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
  const plan = await loadPlan(planDirPath(root, slug))
  await assertNoGitOperation(root)
  const { checkouts, overlay } = await recoveryCheckouts(root, plan, checkpoint, {
    base,
    mode: "verify",
  })
  if (!(await checkoutsCurrent(root, checkouts, base)))
    throw new Error(
      `Implementation cannot resume safely for ${slug}; its preserved work needs repair`,
    )
  const integration = checkouts[0]!
  // Judge the admitted integration OID, never the movable plan branch name.
  const issues = await planRecordIntegrityIssues(
    root,
    checkpoint.planDir,
    approvedPlanRef(checkpoint),
    integration.head,
  )
  if (issues.length)
    throw new Error(`Implementation records still need repair: ${issues.join("; ")}`)
  // Pin the integration head and resumable interrupted edits across the whole read-only proof.
  const pinned = await ownedIntegration(root, plan, checkpoint, "verify")
  if (pinned.head !== integration.head || pinned.overlay !== overlay)
    throw new Error("Interrupted integration edits changed during repair verification")
}

/** Recover stale run baselines without starting workers or discarding preserved implementation. */
export async function recoverFactoryRun(directory: string, requested: string): Promise<string> {
  const root = await repositoryRoot(directory)
  const dir = await resolvePlanDir(root, requested)
  // Publication is checked before the plan is parsed, as implementation admission does.
  await requirePublishedPlan(root, dir, "recovery")
  const plan = await loadPlan(dir)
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
  if (!recoverablePhase(checkpoint)) {
    throw new Error(`refused: recovery requires a failed or stopped run, not ${checkpoint.phase}`)
  }
  const config = await loadFactoryConfig(root)
  if (
    (await currentBranch(root)) !== config.baseBranch ||
    checkpoint.baseBranch !== config.baseBranch
  ) {
    throw new Error("refused: recovery must run on the saved, configured base branch")
  }
  if ((await planRecordsStatus(root, planRecordDir(plan.slug), PLAN_ROLLUP_RECORD)).trim())
    throw new Error("refused: recovery requires clean published plan records")
  await assertNoGitOperation(root)
  const base = await revParse(root, "HEAD")
  if (!(await isAncestor(root, checkpoint.base, base)))
    throw new Error(
      `refused: saved base ${checkpoint.base} is no longer an ancestor of HEAD ${base}`,
    )
  const { checkouts, adopted } = await recoveryCheckouts(root, plan, checkpoint, {
    base,
    mode: "recover",
  })
  if (
    checkpoint.base === base &&
    adopted.size === 0 &&
    (await checkoutsCurrent(root, checkouts, base))
  )
    return `Saved baseline for ${plan.slug} is already current.`
  const backup = join(slugDir(root, plan.slug), `recovery-${crypto.randomUUID()}.json`)
  await writeFile(backup, `${JSON.stringify({ checkpoint, checkouts }, null, 2)}\n`, { flag: "wx" })
  // recoveryCheckouts already built and preflighted every merged tree; advance each
  // checkout in turn, keeping both its head and the base as parents to preserve history.
  await forEachSequentially(checkouts, async (checkout) => {
    await advanceCheckout(checkout, base, checkout.tree)
  })
  const advanced = checkpoint.base !== base
  // A verified crash-window landing is adopted as the completion the checkpoint missed.
  for (const [id, landingOid] of adopted)
    checkpoint.tasks[id] = { ...checkpoint.tasks[id]!, stage: "done", landingOid }
  checkpoint.base = base
  if (advanced) {
    // A repaired baseline is a new approved contract: the previous integration
    // campaign's rounds and findings cannot judge it, so start a complete review.
    checkpoint.integration = undefined
    // Keep the cause named: the run is still failed until resumed, now on a recovered base.
    if (checkpoint.failureReason)
      checkpoint.failureReason = `baseline recovered at ${base} (backup ${backup}); previous failure: ${checkpoint.failureReason}`
  }
  await saveCheckpoint(root, checkpoint)
  const adoption = adopted.size
    ? `; adopted verified landing(s): ${[...adopted].map(([id, oid]) => `${id} at ${oid}`).join(", ")}`
    : ""
  return `Recovered ${plan.slug} at ${base}; preserved task progress and all prior commits${adoption}; backup: ${backup}; implementation was not started.`
}

async function verifyProgress(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  heads: { base: string; integration: string },
): Promise<void> {
  const tasks = new Map(plan.tasks.map((task) => [task.id, task]))
  await forEachSequentially(Object.entries(checkpoint.tasks), async ([id, progress]) => {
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
  })
  const completed = plan.tasks.filter((task) => task.status === "done")
  await forEachSequentially(completed, async (task) => {
    if (!task.mergedAs) throw new Error(`refused: completed task ${task.id} has no landing OID`)
    if (!(await isAncestor(root, task.mergedAs, heads.base)))
      throw new Error(
        `refused: landing ${task.mergedAs} of completed task ${task.id} is not on the base`,
      )
  })
}

/**
 * Prove ownership of every saved checkout and build its recovered tree. In
 * "verify" mode a resumable integration overlay is pinned and a missing
 * checkout is judged from its preserved branch (a missing integration branch
 * from the pinned base); in "recover" mode the overlay refuses recovery and a
 * missing checkout is reattached to its branch, the integration checkout
 * being created from the pinned base when its branch is gone too. A pending
 * task whose committed landing verifies is returned in `adopted` and judged
 * as landed rather than as a checkout to advance.
 */
async function recoveryCheckouts(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  options: { base: string; mode: "verify" | "recover" },
): Promise<{ checkouts: RecoveryCheckout[]; overlay?: string; adopted: Map<string, string> }> {
  const { base, mode } = options
  const { integration, pending } = recoveryCheckoutPaths(root, plan, checkpoint)
  const { head: integrationHead, overlay } = await ownedIntegration(root, plan, checkpoint, mode)
  await verifyProgress(root, plan, checkpoint, { base, integration: integrationHead })
  const heads = [{ ...integration, head: integrationHead }]
  const adopted = new Map<string, string>()
  await forEachSequentially(pending, async ({ task, checkout }) => {
    const landing = await committedLanding(root, checkpoint, task, integrationHead)
    if (landing !== undefined) {
      adopted.set(task.id, landing)
      return
    }
    const head = await pendingCheckoutHead(root, checkout, mode)
    if (head !== undefined) heads.push({ ...checkout, head })
  })
  const context = await recoveryContext(root, plan, checkpoint, { base, adopted })
  const checkouts = await mapSequentially(
    heads,
    async (checkout): Promise<RecoveryCheckout> => ({
      ...checkout,
      tree: await recoveryTree(
        root,
        { head: checkout.head, label: `checkout ${checkout.branch} (${checkout.path})` },
        base,
        context,
      ),
    }),
  )
  return { checkouts, overlay, adopted }
}

/**
 * Prove the integration checkout's ownership and return the head recovery
 * judges with its resumable overlay. An absent checkout that Git no longer
 * registers is judged from its plan branch, or from the pinned base when that
 * branch is gone; "recover" mode reattaches it to the branch, or creates the
 * branch there, under the held run lock before judging it like any checkout.
 * @throws {Error} When the checkout is foreign, stale-registered, or holds an overlay recovery would discard.
 */
async function ownedIntegration(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  mode: "verify" | "recover",
): Promise<{ head: string; overlay?: string }> {
  const integration = integrationCheckout(root, plan.slug)
  if (!(await pathPresent(integration.path))) {
    if (mode === "verify")
      return { head: await admittedIntegrationHead(root, integration, checkpoint.base) }
    await assertWorktreeUnregistered(root, integration)
    // The run lock is held, so no factory run registers this plan's worktrees concurrently.
    const args = (await branchExists(root, integration.branch))
      ? ["worktree", "add", integration.path, integration.branch]
      : ["worktree", "add", "-b", integration.branch, integration.path, checkpoint.base]
    await serializedWorktree(() => gitOk(root, args))
  }
  const overlay = await assertOwnedCheckout(
    root,
    integration,
    resumableIntegrationEdits(plan, checkpoint, integration),
  )
  if (overlay !== undefined && mode === "recover")
    throw new Error(
      `refused: ${integration.path} holds resumable interrupted integration edits; resume implementation to preserve them before recovery`,
    )
  return { head: await revParse(integration.path, "HEAD"), overlay }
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
    await serializedWorktree(() => gitOk(root, ["worktree", "add", checkout.path, checkout.branch]))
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
 * completion, so a crash between them leaves a done record the checkpoint
 * lacks. The record is judged exactly as in-run record repair judges it: the
 * host's projection of the approved packet, where unreadable progress carries
 * no claim, and a new done claim must name the task branch head reachable from
 * the integration head. A verified landing is adopted rather than restarted or
 * skipped; an unverifiable one fails closed.
 * @returns The verified landing OID, or `undefined` when the record makes no new done claim.
 * @throws {Error} When the record claims a landing that cannot be verified.
 */
async function committedLanding(
  root: string,
  checkpoint: Checkpoint,
  task: Task,
  integrationHead: string,
): Promise<string | undefined> {
  const file = `${checkpoint.planDir}/${taskPacketRelPath(task.file)}`
  if (!(await gitOk(root, ["ls-tree", integrationHead, "--", file])).trim()) return
  const approved = await gitOk(root, ["show", `${approvedPlanRef(checkpoint)}:${file}`])
  const current = await gitOk(root, ["show", `${integrationHead}:${file}`])
  return verifiedCommittedLanding({
    worktree: root,
    id: task.id,
    approved,
    text: repairedPlanDocument(file, approved, current, checkpoint.planDir),
    head: integrationHead,
    branch: checkpoint.tasks[task.id]?.branch,
    judge: "recover",
  })
}

/**
 * The checkouts a saved run owns, in checkpoint order, each paired with the task it serves.
 * @throws {Error} When a saved task is absent from the plan or a saved checkout is outside factory ownership.
 */
function recoveryCheckoutPaths(root: string, plan: Plan, checkpoint: Checkpoint): RunCheckoutPaths {
  const published = new Map(plan.tasks.map((task) => [task.id, task]))
  const saved = Object.entries(checkpoint.tasks).map(([id, progress]) => {
    const task = published.get(id)
    if (!task) throw new Error(`refused: saved task ${id} is absent from the published plan`)
    return { task, progress }
  })
  const integration = integrationCheckout(root, plan.slug)
  if (
    checkpoint.planBranch !== integration.branch ||
    checkpoint.integrationWorktree !== integration.path ||
    checkpoint.planDir !== planRecordDir(plan.slug)
  ) {
    throw new Error("refused: saved integration checkout is outside factory ownership")
  }
  return {
    integration,
    pending: saved
      .filter(({ progress }) => progress.stage !== "done")
      .map(({ task, progress }) => {
        const expected = taskCheckout(root, plan.slug, task.id)
        if (progress.worktree !== expected.path || progress.branch !== expected.branch) {
          throw new Error(`refused: saved task ${task.id} is outside factory ownership`)
        }
        return { task, checkout: expected }
      }),
  }
}

/**
 * Gather the approved inputs once per recovery; only merging and run notes depend on a checkout.
 * `adopted` holds verified crash-window landings recorded alongside the checkpoint's own completions.
 */
async function recoveryContext(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  options: { base: string; adopted?: ReadonlyMap<string, string> },
): Promise<RecoveryContext> {
  const { base, adopted = new Map<string, string>() } = options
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
  const directory = planRecordDir(plan.slug)
  const recordPath = directory.split("/")
  const completed = new Map<string, string>()
  const landed = plan.tasks.filter(
    (task) => adopted.has(task.id) || checkpoint.tasks[task.id]?.stage === "done",
  )
  await forEachSequentially(landed, async (task) => {
    const text = await gitOk(root, [
      "show",
      `${approved}:${directory}/${taskPacketRelPath(task.file)}`,
    ])
    const landingOid = adopted.get(task.id) ?? checkpoint.tasks[task.id]?.landingOid
    // A done task without its landing commit cannot be recorded as landed; never write a guessed OID.
    if (!landingOid) throw new Error(`cannot recover task ${task.id}: missing landing OID`)
    const document = withFrontmatter(text, landedTaskUpdates(landingOid))
    completed.set(
      taskPacketName(task.file),
      await gitOkWithInput(root, ["hash-object", "-w", "--stdin"], document),
    )
  })
  return {
    recordPath,
    records: await revParse(root, `${approved}:${directory}`),
    status: await gitOk(root, ["show", `${approved}:${directory}/${PLAN_STATUS_DOCUMENT}`]),
    completed,
  }
}

/** Exit status `git merge-tree --write-tree` reports when the merge completes with conflicts (0 means clean). */
const MERGE_TREE_CONFLICT_EXIT = 1

/**
 * Merge `base` into the record-aligned `parent` without touching any checkout.
 * @throws {Error} A `refused:` error naming the conflicted paths and the preserved
 *   work they belong to, or the generic Git failure for any other nonzero exit.
 */
async function mergedRecoveryTree(
  root: string,
  parent: string,
  base: string,
  label: string,
): Promise<string> {
  const args = ["merge-tree", "--write-tree", "--name-only", parent, base]
  const result = await git(root, args)
  const [tree = "", ...rest] = result.stdout.split("\n")
  if (result.code === 0) return tree.trim()
  if (result.code === MERGE_TREE_CONFLICT_EXIT) {
    const end = rest.indexOf("")
    const paths = (end < 0 ? rest : rest.slice(0, end)).filter(Boolean)
    throw new Error(
      `refused: saved base ${base} conflicts with preserved work in ${label}: ${paths.join(", ") || "(unnamed paths)"}; resolve the conflict between that work and the base before repairing`,
    )
  }
  throw new Error(
    `git ${args.join(" ")} failed in ${root}: ${result.stderr.trim() || result.stdout.trim()}`,
  )
}

/**
 * Refresh this plan's records, then merge base changes without landing preserved task work.
 * `source.label` names the preserved work in a conflict refusal.
 */
async function recoveryTree(
  root: string,
  source: { head: string; label: string },
  base: string,
  context: RecoveryContext,
): Promise<string> {
  const { head, label } = source
  const { recordPath } = context
  const aligned = await editTree(
    root,
    await revParse(root, `${head}^{tree}`),
    recordPath.slice(0, -1),
    new Map([[recordPath.at(-1)!, { type: "tree", oid: context.records }]]),
  )
  const parent = await commitTree(root, aligned, [head], "fix(factory): refresh recovery records")
  const merged = await mergedRecoveryTree(root, parent, base, label)
  const notes = await runNotesBlob(root, head, context)
  const tree = await editTree(
    root,
    merged,
    recordPath,
    new Map([[PLAN_STATUS_DOCUMENT, { type: "blob", oid: notes }]]),
  )
  if (context.completed.size === 0) return tree
  const done = new Map(
    [...context.completed].map(([name, oid]): [string, TreeEdit] => [name, { type: "blob", oid }]),
  )
  return editTree(root, tree, [...recordPath, TASK_PACKETS_DIRECTORY], done)
}

/** Keep the checkout's own factory run notes on top of the approved STATUS.md. */
async function runNotesBlob(root: string, head: string, context: RecoveryContext): Promise<string> {
  const file = [...context.recordPath, PLAN_STATUS_DOCUMENT].join("/")
  const present = (await gitOk(root, ["ls-tree", head, "--", file])).trim() !== ""
  const current = present ? await gitOk(root, ["show", `${head}:${file}`]) : undefined
  const text = repairedPlanDocument(file, context.status, current, context.recordPath.join("/"))
  return gitOkWithInput(root, ["hash-object", "-w", "--stdin"], text)
}

/**
 * Whether every checkout already holds its merged tree and descends from `base`;
 * an equal tree alone is not current, because the factory refuses to reattach a
 * plan branch that does not descend from the pinned base.
 */
async function checkoutsCurrent(
  root: string,
  checkouts: RecoveryCheckout[],
  base: string,
): Promise<boolean> {
  return (
    await Promise.all(
      checkouts.map(
        async (checkout) =>
          checkout.tree === (await revParse(root, `${checkout.head}^{tree}`)) &&
          (await isAncestor(root, base, checkout.head)),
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

async function assertOwnedCheckout(
  root: string,
  checkout: CheckoutPath,
  allowIntegrationEdits = false,
): Promise<string | undefined> {
  if (!(await pathPresent(checkout.path)))
    throw new Error(`refused: checkout is missing: ${checkout.path}`)
  if (
    (await repositoryRoot(checkout.path)) !== checkout.path ||
    (await currentBranch(checkout.path)) !== checkout.branch ||
    (await gitCommonDir(root)) !== (await gitCommonDir(checkout.path))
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

/**
 * Fast-forward a checkout to `tree` on a commit whose parents are its head and
 * `base`. The commit is written even when the tree is unchanged unless the head
 * already descends from `base`, so a recovered checkout always has the pinned
 * base in its history.
 */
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
  if (
    (await revParse(checkout.path, "HEAD^{tree}")) === tree &&
    (await isAncestor(checkout.path, base, checkout.head))
  )
    return
  // The checkout head stays first parent so the fast-forward keeps its first-parent history.
  const commit = await commitTree(
    checkout.path,
    tree,
    [checkout.head, base],
    "fix(factory): recover published plan baseline",
  )
  await gitOk(checkout.path, ["merge", "--ff-only", commit])
  if (
    (await revParse(checkout.path, "HEAD^{tree}")) !== tree ||
    !(await statusClean(checkout.path))
  ) {
    throw new Error(`recovery verification failed: ${checkout.path}`)
  }
}
