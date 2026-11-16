import { checkoutSnapshot } from "./checkoutSnapshot.ts"
import { failedExecution, type GateExecution } from "./gateFingerprint.ts"
import { type GateCommandOptions, runGate } from "./gateRun.ts"
import { changedPathListing } from "./gitStatus.ts"
import {
  realOrListedPath,
  SHARED_CONTROL_CHANGE,
  type SharedGitState,
  sharedControlDigest,
  sharedGitState,
  sharedGitStateChanges,
  sharedHostScratchRoot,
} from "./sharedGitState.ts"
import type { Gate } from "./types.ts"

/** What a checked gate must leave untouched: its checkout and the shared Git control files. */
interface GateGuardState {
  checkout: string
  control: string
}

async function gateGuardState(worktree: string): Promise<GateGuardState> {
  const [checkout, control] = await Promise.all([
    checkoutSnapshot(worktree),
    sharedControlDigest(worktree),
  ])
  return { checkout, control }
}

/**
 * Execute one gate command and fail it when it changed project files, checkout
 * Git state, or the {@link SHARED_CONTROL_CHANGE} that every linked worktree
 * shares, naming that gate: a gate may write only ignored output, so a mutating
 * gate fails its own proof instead of leaving byproducts to be blamed on a later
 * role or silently changing how Git (including the host's own commit hooks)
 * behaves in other checkouts. This check does not undo the change: on the task path the
 * byproducts stay for the retried developer to remove or commit as reviewed
 * implementation work, and only the integration path restores a checkout that
 * was clean before its gates ran.
 * Shared refs are deliberately not compared, because concurrent host work and the
 * user's own fetches or stashes legitimately move them while a gate runs.
 */
async function checkedGate(
  gate: Gate,
  worktree: string,
  log: (message: string) => void,
  options: GateCommandOptions = {},
): Promise<GateExecution> {
  const before = await gateGuardState(worktree)
  const run = await runGate(gate, worktree, log, options)
  const after = await gateGuardState(worktree)
  let choice: string[]
  if (after.checkout === before.checkout) {
    choice = []
  } else {
    choice = [await checkoutViolation(gate, worktree)]
  }
  let choice2: string[]
  if (after.control === before.control) {
    choice2 = []
  } else {
    choice2 = [
      `gate '${gate.name}' changed the shared ${SHARED_CONTROL_CHANGE}; gates may write only ignored output.`,
    ]
  }
  const violations = [...choice, ...choice2]
  if (violations.length === 0) {
    return run
  }
  log(`gate '${gate.name}': changed project files or Git state`)
  return failedExecution(run, ...violations)
}

/** Describe a checkout change by gate name with a locale-independent status listing. */
async function checkoutViolation(gate: Gate, worktree: string): Promise<string> {
  const paths = await changedPathListing(worktree)
  return `gate '${gate.name}' changed project files or Git state; gates may write only ignored output.\nCheckout status after the gate:\n${paths.join("\n") || "(none listed; HEAD or the index changed)"}`
}

interface PreparationState {
  checkout: string
  shared: SharedGitState
  /** The setup checkout's resolved path, whose own branch is never exempt as owned elsewhere. */
  guarded: string
  /**
   * Shared build root ({@link sharedHostScratchRoot}) holding every checkout's
   * build directory, under which the host disposable scratch checkouts of any
   * worktree of the repository live.
   */
  hostScratch: string
}

/**
 * Everything setup must leave untouched: the checkout itself and the refs,
 * {@link SHARED_CONTROL_CHANGE} and worktree registrations a linked worktree
 * shares with its source repository. The shared build root identifies
 * concurrent host disposable checkouts rooted at any worktree, whose detached
 * registrations are never attributed to setup; every other detached
 * registration added or removed by setup is reported.
 */
async function preparationState(worktree: string): Promise<PreparationState> {
  const [checkout, shared, guarded, hostScratch] = await Promise.all([
    checkoutSnapshot(worktree),
    sharedGitState(worktree),
    realOrListedPath(worktree),
    sharedHostScratchRoot(),
  ])
  return { checkout, shared, guarded, hostScratch }
}

/** Name what a setup command changed, or nothing when it stayed within ignored output. */
function preparationViolation(
  before: PreparationState,
  after: PreparationState,
): string | undefined {
  let choice3: string[]
  if (before.checkout === after.checkout) {
    choice3 = []
  } else {
    choice3 = ["project files or checkout Git state"]
  }
  const violations = [
    ...choice3,
    ...sharedGitStateChanges(before.shared, after.shared, before.guarded, before.hostScratch).map(
      (change) => `shared Git ${change}`,
    ),
  ]
  if (violations.length > 0) {
    return violations.join("; ")
  }
  return undefined
}

export { checkedGate, preparationState, preparationViolation }
