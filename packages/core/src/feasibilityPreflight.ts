import { planRecordPrefix } from "./executionContract.ts"
import { feasibilityIssue } from "./feasibilitySection.ts"
import type { GateRunOptions } from "./gateResult.ts"
import { git, gitOk, LITERAL_PATHSPECS } from "./git.ts"
import { statusClean } from "./gitStatus.ts"
import type { CleanupFailure } from "./gitWorktree.ts"
import { logCheckoutCleanup } from "./lifecycle.ts"
import { guardedCheckout, prove } from "./lifecycleProof.ts"
import { preflightChecks } from "./planChecks.ts"
import type { Plan } from "./types.ts"

/** Disposable checkout scope of baseline preflight proofs. */
const PREFLIGHT_SCOPE = "preflight"

/**
 * Execute approval-authorized baseline proofs on the source checkout's HEAD
 * without accepting product implementation; see {@link preflightAt}.
 * Legacy manifests without preflight checks are left to their existing task-gate policy.
 * @returns The host evidence block (header plus each command's output), or none for legacy plans.
 */
function runPlanPreflight(
  plan: Plan,
  directory: string,
  log: (message: string) => void,
  options: Pick<GateRunOptions, "onProgress"> & { signal?: AbortSignal } = {},
): Promise<string[]> {
  return preflightAt({ plan, directory, ref: "HEAD", clean: "checkout", log, ...options })
}

/**
 * What a preflight requires clean in its source checkout: the whole checkout
 * of a host-owned one (the approval checkout), or only the plan's own record of
 * a checkout that holds more than the host's work: the person's base checkout
 * at admission, or a planning checkout where sibling plans are concurrently
 * authored.
 */
type CleanScope = "checkout" | "planRecord"

/** `git diff --quiet` exit status meaning the compared trees differ. */
const DIFF_DIFFERS = 1

/** One baseline preflight request against a pinned commit of a source checkout. */
interface PreflightRequest {
  plan: Plan
  /** Clean source checkout; it is never used as the proof's working directory. */
  directory: string
  /** Commit of `directory` whose tracked content the proofs run against. */
  ref: string
  clean: CleanScope
  log: (message: string) => void
  signal?: AbortSignal
  /**
   * Receives each failed proof checkout cleanup step; defaults to reporting it
   * to `log`, so a caller that silences gate output can still observe a leak.
   */
  onCleanupFailure?: CleanupFailure
  /** Told each baseline gate as it starts; its output is never logged by this call. */
  onProgress?: GateRunOptions["onProgress"]
}

/**
 * Run the preflight checks uncached in a fresh, hook-free disposable checkout
 * of `ref`, using approved plan setup only for shared baselines. Ignored dependencies,
 * build output and checkout hooks in the source checkout cannot supply the baseline.
 * Throws on invalid witnesses, failed/cancelled commands, a dirty source checkout
 * or any change to the proof checkout's tracked/untracked state, its history or
 * shared repository state; ignored build output is the only permitted artifact.
 */
async function preflightAt(request: PreflightRequest): Promise<string[]> {
  const {
    plan,
    directory,
    ref,
    clean,
    log,
    signal,
    onCleanupFailure = logCheckoutCleanup(PREFLIGHT_SCOPE, log),
    onProgress,
  } = request
  if (!plan.preflightChecks) {
    return [] // Legacy plans remain readable and executable with configured task proofs.
  }
  const issue = feasibilityIssue(plan)
  if (issue) {
    throw new Error(issue)
  }
  const checks = preflightChecks(plan)
  const recordPrefix = await planRecordPrefix(directory, plan)
  if (clean === "checkout") {
    if (!(await statusClean(directory))) {
      throw new Error("feasibility checks require a clean checkout")
    }
  } else {
    await assertRecordPinned(directory, recordPrefix, ref)
  }
  const recordPath = recordPrefix.slice(0, -1)
  const results = await guardedCheckout(
    directory,
    ref,
    // Each gate and preparation step fails by name when it changes project files or Git state.
    // Failing inside the checkout keeps the red gate's output ahead of any appended
    // history, branch or shared-state violation instead of hiding behind it.
    (checkout) =>
      prove(checks, checkout, log, {
        signal,
        onProgress,
        rejectCheckoutChanges: true,
        failure: "Plan feasibility failed before implementation",
      }),
    { onCleanupFailure, scope: PREFLIGHT_SCOPE },
  )
  const header = `Preflight '${plan.slug}' (${recordPath}): ${results.length} baseline check(s) passed in a fresh checkout`
  return [[header, ...results].join("\n")]
}

/**
 * Require the plan record the caller validated from the working tree to be
 * exactly the record at the pinned commit: nothing staged, unstaged or
 * untracked under `recordPrefix`, and its working tree identical to `ref`
 * even if HEAD moved after `ref` was read. Paths outside the record (such as
 * a sibling plan still being authored) cannot affect a proof that runs in a
 * fresh checkout of `ref`.
 */
async function assertRecordPinned(directory: string, recordPrefix: string, ref: string) {
  const status = await gitOk(directory, [
    LITERAL_PATHSPECS,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--no-renames",
    "--",
    recordPrefix,
  ])
  if (status !== "") {
    throw new Error(
      `feasibility checks require a clean plan record: ${recordPrefix} has uncommitted changes`,
    )
  }
  const diff = await git(directory, [
    LITERAL_PATHSPECS,
    "diff",
    "--quiet",
    "--no-ext-diff",
    "--no-textconv",
    ref,
    "--",
    recordPrefix,
  ])
  if (diff.code === DIFF_DIFFERS) {
    throw new Error(
      `feasibility checks require the plan record ${recordPrefix} to match the pinned commit ${ref}`,
    )
  }
  if (diff.code !== 0) {
    throw new Error(`plan record comparison failed: ${diff.stderr.trim()}`)
  }
}

export { PREFLIGHT_SCOPE, preflightAt, runPlanPreflight }
