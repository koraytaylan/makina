/** Approval preconditions on the planning and base checkouts, the disposable approval checkout and the readiness proofs run in it. */
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import { planRecordsRefusal } from "./baseCheckout.ts"
import { loadFactoryConfig } from "./config.ts"
import { shellQuote } from "./execution.ts"
import { runExecutionChecks } from "./executionWitness.ts"
import { runPlanPreflight } from "./feasibilityPreflight.ts"
import { isAbsentPathError } from "./fsPath.ts"
import type { GateRunOptions } from "./gateResult.ts"
import { checkoutAt, currentBranch } from "./gitRepository.ts"
import { withDisposableScratchCheckout } from "./gitWorktree.ts"
import { logCheckoutCleanup } from "./lifecycle.ts"
import { planningHome } from "./planningRecordRead.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { relativeInside } from "./planPaths.ts"
import { verifyPlanRecordReadiness } from "./planRecord.ts"
import type { Plan } from "./types.ts"

/**
 * Run approval or legacy-publication proofs in a host-owned disposable worktree of
 * `ref` that may commit. Checkout hooks are disabled so they cannot provision
 * dependencies and hide a missing approved setup route. Cleanup removes the worktree,
 * its registration and directory, and its unique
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
  options: {
    requireExecutionChecks: boolean
    signal?: AbortSignal
    onProgress?: GateRunOptions["onProgress"]
  },
): Promise<void> {
  const { requireExecutionChecks, signal, onProgress } = options
  await verifyPlanRecordReadiness(directory, plan)
  await runPlanPreflight(plan, directory, log, { signal, onProgress })
  if (requireExecutionChecks || plan.executionChecks) {
    await runExecutionChecks(directory, plan, log, { signal, onProgress })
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
      `planning checkout ${directory} for ${branch} is missing; restore it (git worktree add --force ${shellQuote(directory)} ${shellQuote(branch)}) before approval`,
    )
  })
  return actual === join(realHome, inside)
}

/**
 * Check that the configured base is unchanged, the planning worktree exists at its
 * canonical path and is clean on its branch, and the user checkout is on the base with its plan
 * records committed. Every other uncommitted change in the user checkout is theirs and never judged:
 * the approval is built in a checkout of its own.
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
  if ((await currentBranch(root)) !== record.baseBranch) {
    throw new Error(
      `approval requires the configured base branch ${record.baseBranch} checked out in ${root}`,
    )
  }
  const uncommitted = await planRecordsRefusal(root)
  if (uncommitted !== undefined) {
    throw new Error(uncommitted)
  }
}

export { assertApprovalPreconditions, proveApprovalReadiness, withApprovalCheckout }
