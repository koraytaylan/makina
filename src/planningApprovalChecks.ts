/** Approval preconditions on the planning and base checkouts, the disposable approval checkout and the readiness proofs run in it. */
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import { loadFactoryConfig } from "./config.ts"
import { runExecutionChecks } from "./executionWitness.ts"
import { runPlanPreflight } from "./feasibilityPreflight.ts"
import { isAbsentPathError } from "./fsPath.ts"
import { gateProgressLine } from "./gateRun.ts"
import { checkoutAt } from "./gitRepository.ts"
import { withDisposableScratchCheckout } from "./gitWorktree.ts"
import { logCheckoutCleanup } from "./lifecycle.ts"
import { noop } from "./noop.ts"
import { loadPlan } from "./plan.ts"
import { planningHome } from "./planningRecords.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { planDirPath, relativeInside } from "./planPaths.ts"
import { verifyPlanRecordReadiness } from "./planRecord.ts"
import { forEachSequentially } from "./sequential.ts"
import type { Plan } from "./types.ts"

/**
 * Run approval or legacy-publication proofs in a host-owned disposable worktree of
 * `ref` that may commit. Checkout hooks are disabled so they cannot provision
 * dependencies and hide a missing approved setup route. Cleanup always force-removes
 * the worktree, deletes its directory, prunes registration and deletes its unique
 * build directory; a cleanup failure is logged and never replaces the outcome.
 */
async function withApprovalCheckout<T>(
  root: string,
  ref: string,
  log: (message: string) => void,
  work: (directory: string) => Promise<T>,
): Promise<T> {
  return await withDisposableScratchCheckout(
    root,
    { ref, name: "approval", onCleanupFailure: logCheckoutCleanup("approval", log) },
    work,
  )
}

/**
 * Prove a committed plan in an approval checkout: committed records, preflight, and
 * (when required or declared) fresh-checkout execution witnesses. Legacy drafts
 * without execution checks remain publishable, so the planning path requires them
 * explicitly.
 */
async function proveApprovalReadiness(
  directory: string,
  plan: Plan,
  log: (message: string) => void,
  options: { requireExecutionChecks: boolean; signal?: AbortSignal },
): Promise<void> {
  const { requireExecutionChecks, signal } = options
  await verifyPlanRecordReadiness(directory, plan)
  await runPlanPreflight(plan, directory, log, signal)
  if (requireExecutionChecks || plan.executionChecks) {
    await runExecutionChecks(directory, plan, log, { signal })
  }
}

/**
 * Whether `directory` lies strictly inside the planning home and resolves to the
 * same place beneath the canonical home: symlinks among the home's own ancestors
 * (a symlinked `$HOME` or `XDG_STATE_HOME`, macOS `/var`) are accepted, while a
 * symlinked key directory or worktree below the home is refused. Throws a restore
 * instruction naming `branch` when the checkout is provably absent, and rethrows
 * every other resolution failure, including one resolving the home itself.
 */
async function canonicalPlanningCheckout(directory: string, branch: string): Promise<boolean> {
  const home = planningHome()
  const inside = relativeInside(home, directory)
  if (inside === undefined) {
    return false
  }
  // The home resolves first, so its own failure is never reported as a missing checkout.
  const realHome = await realpath(home)
  const actual = await realpath(directory).catch((error: unknown) => {
    if (!isAbsentPathError(error)) {
      throw error
    }
    // A deleted worktree usually stays registered, so `git worktree add` alone is refused.
    throw new Error(
      `planning checkout ${directory} for ${branch} is missing; restore it (git worktree prune, then git worktree add ${directory} ${branch}) before approval`,
    )
  })
  return actual === join(realHome, inside)
}

/**
 * Check that the configured base is unchanged, the planning worktree exists at its
 * canonical path and is clean on its branch, and the user checkout is clean on the base.
 */
async function assertApprovalPreconditions(root: string, record: PlanningRecord): Promise<void> {
  const config = await loadFactoryConfig(root)
  if (config.baseBranch !== record.baseBranch) {
    throw new Error(
      "configured base branch changed since planning; re-review the batch against the intended base before approval",
    )
  }
  if (!(await canonicalPlanningCheckout(record.directory, record.branch))) {
    throw new Error(
      `planning checkout ${record.directory} is not a canonical path inside the planning home ${planningHome()}; a symlinked worktree or key directory is refused`,
    )
  }
  if (!(await checkoutAt(record.directory, { branch: record.branch }))) {
    throw new Error("planning checkout changed or is dirty")
  }
  if (!(await checkoutAt(root, { branch: record.baseBranch }))) {
    throw new Error(
      `approval requires a clean checkout of configured base branch ${record.baseBranch}`,
    )
  }
}

/** Progress and cancellation of the approval preflight; `progress` carries the conversation-visible milestones. */
interface PreflightOptions {
  log: (message: string) => void
  signal?: AbortSignal
  progress?: (message: string) => void
}

async function approvalPreflight(
  record: PlanningRecord,
  directory: string,
  { log, signal, progress = noop }: PreflightOptions,
): Promise<void> {
  await forEachSequentially(record.plans, async (brief, index) => {
    signal?.throwIfAborted()
    log(`approval proof ${index + 1}/${record.plans.length}: ${brief.slug}`)
    progress(`Proving plan ${index + 1} of ${record.plans.length}: ${brief.slug}`)
    const plan = await loadPlan(planDirPath(directory, brief.slug))
    // Gate start and exit lines reach the conversation too; every other line stays in the log.
    const gateLog = (message: string): void => {
      log(message)
      const line = gateProgressLine(message)
      if (line !== undefined) {
        progress(line)
      }
    }
    await proveApprovalReadiness(directory, plan, gateLog, {
      requireExecutionChecks: true,
      signal,
    })
  })
}

export {
  approvalPreflight,
  assertApprovalPreconditions,
  proveApprovalReadiness,
  withApprovalCheckout,
}
