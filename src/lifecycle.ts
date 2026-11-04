import { copyFile, mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { SNAPSHOT_DIFF } from "./checkoutSnapshot.ts"
import { loadCheckpoint } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { type ExecutionBaselineOptions, executionBaselineIssues } from "./executionBaseline.ts"
import { applicableConstraints, executionIssue, planRecordPrefix } from "./executionContract.ts"
import { INTEGRATION_EXECUTION } from "./executionFields.ts"
import { lstatIfPresent } from "./fsPath.ts"
import { runGates } from "./gates.ts"
import { git } from "./git.ts"
import { revParse } from "./gitRepository.ts"
import { type CleanupFailure, withDisposableScratchCheckout } from "./gitWorktree.ts"
import { planRecordsDirty } from "./integrationEdits.ts"
import { noop } from "./noop.ts"
import { pendingTasks, taskChecks } from "./planChecks.ts"
import { foldSequentially, forEachSequentially, mapSequentially } from "./sequential.ts"
import {
  realOrListedPath,
  type SharedGitState,
  sharedGitState,
  sharedGitStateChanges,
  sharedHostScratchRoot,
} from "./sharedGitState.ts"
import { type SnapshotEntry, snapshotEntry } from "./snapshotEntries.ts"
import type {
  ExecutionCheck,
  ExecutionConstraint,
  FactoryConfig,
  Gate,
  Plan,
  Task,
} from "./types.ts"

/**
 * Options of {@link runExecutionChecks}; execution witnesses never accept
 * plan-owned working-tree files as sources.
 */
type ExecutionCheckOptions = Omit<ExecutionBaselineOptions, "allowPlanWorkingTree"> & {
  /**
   * Receives each failed witness checkout cleanup step; defaults to reporting
   * it to `log` (see {@link logCheckoutCleanup}), so a caller that silences
   * gate output can still observe a leaked checkout.
   */
  onCleanupFailure?: CleanupFailure
}

/** The setup a check runs under: the integration preparation, or its first pending task's setup. */
function setupChoice(
  plan: Plan,
  tasks: readonly Task[],
  integration: boolean,
  checkName: string,
): Gate[] | undefined {
  if (integration) {
    return integrationPreparation(plan)
  }
  const [task] = tasks
  if (task === undefined) {
    throw new Error(`Execution check ${checkName} has no pending task`)
  }
  return task.setupChecks
}

/** Exercise pending task routes on accepted prerequisites and integration feasibility on its approved baseline, not product acceptance. */
async function runExecutionChecks(
  root: string,
  plan: Plan,
  log: (message: string) => void,
  options: ExecutionCheckOptions = {},
): Promise<string[]> {
  const {
    signal,
    baselineRef = "HEAD",
    onCleanupFailure = logCheckoutCleanup(WITNESS_SCOPE, log),
  } = options
  signal?.throwIfAborted()
  const recordPrefix = await planRecordPrefix(root, plan)
  const issue = executionIssue(plan, recordPrefix)
  if (issue) {
    throw new Error(issue)
  }
  const baselineIssues = await executionBaselineIssues(root, plan, options)
  if (baselineIssues.length > 0) {
    throw new Error(baselineIssues.join("\n"))
  }
  const proof: string[] = []
  await forEachSequentially(plan.executionChecks ?? [], async (check) => {
    signal?.throwIfAborted()
    const tasks = pendingTasks(plan).filter((task) => check.tasks.includes(task.id))
    const integration = check.tasks.includes(INTEGRATION_EXECUTION)
    if (!(tasks.length > 0 || integration)) {
      return
    }
    let witnessRef: string
    if (integration) {
      witnessRef = options.integrationBaselineRef ?? baselineRef
    } else {
      witnessRef = baselineRef
    }
    const choice = setupChoice(plan, tasks, integration, check.name)
    const route: WitnessRoute = {
      check,
      setup: choice,
      constraints: applicableConstraints(check, new Set(tasks.map((task) => task.id))),
      recordPrefix,
      log,
      signal,
    }
    // Integration feasibility was approved before the product existed; final acceptance
    // separately runs the real integration gates on the preserved implementation.
    const commandEvidence = await guardedCheckout(
      root,
      witnessRef,
      (directory) => proveWitnessRoute(directory, route),
      { onCleanupFailure, scope: WITNESS_SCOPE },
    )
    let choice2: string
    if (integration) {
      choice2 = "integration"
    } else {
      choice2 = `${tasks.length} pending task(s)`
    }
    const evidence = `Execution '${check.name}': ${check.role}; ${choice2}; approved setup + execution witness passed in a fresh checkout\n${commandEvidence.join("\n")}`
    log(evidence)
    proof.push(evidence)
  })
  return proof
}

/** Disposable checkout scope of execution witnesses and replayed plan blockers. */
const WITNESS_SCOPE = "execution witness"

/** One execution check resolved to what its fresh witness checkout must run. */
interface WitnessRoute {
  check: ExecutionCheck
  setup: Gate[] | undefined
  constraints: ExecutionConstraint[]
  recordPrefix: string
  log: (message: string) => void
  signal: AbortSignal | undefined
}

/**
 * Seed fixtures and run architect actions, then prove every constraint on the
 * fresh checkout's exact cited bytes before the witness command runs.
 * Constraint checks prove baseline API, policy or bounds and must not write
 * project files, so one constraint can never rewrite another's source before
 * it is proven; only the witness command may write output.
 */
async function proveWitnessRoute(directory: string, route: WitnessRoute): Promise<string[]> {
  const { check, setup, constraints, recordPrefix, log, signal } = route
  // Existence and regular-file mode at this ref are audited by executionBaselineIssues;
  // here the constraints must still prove the fresh checkout's bytes, not a seeded prototype.
  const sources = await pinSources(
    directory,
    constraints.flatMap((constraint) => constraint.sources),
  )
  await seedFixtures(check, directory)
  const evidence = await prove(check.actions ?? [], directory, log, { signal })
  await assertSourcesUnchanged(directory, sources)
  const gates = constraints.flatMap((constraint) =>
    constraint.checks.map((gate) => ({
      ...gate,
      name: `${constraint.task}/${constraint.name}/${gate.name}`,
      setup,
    })),
  )
  // The approved setup runs once, with the first sweep that carries it. Each
  // constraint gate fails itself, by name, if it changed the checkout.
  if (gates.length > 0) {
    evidence.push(...(await prove(gates, directory, log, { signal, rejectCheckoutChanges: true })))
  }
  await assertSourcesUnchanged(directory, sources)
  let choice3: Gate[] | undefined
  if (gates.length > 0) {
    choice3 = undefined
  } else {
    choice3 = setup
  }
  evidence.push(
    ...(await prove([{ ...check, setup: choice3 }], directory, log, {
      signal,
    })),
  )
  await assertWitnessRecord(directory, recordPrefix)
  return evidence
}

/** Cancellation and cleanup reporting of {@link replayPlanBlockers}. */
interface ReplayOptions {
  signal?: AbortSignal
  /** Receives each failed replay checkout cleanup step; see {@link logCheckoutCleanup}. */
  onCleanupFailure: CleanupFailure
}

/**
 * Reproduce structural failures against preserved implementation, not a
 * substitute compatibility program. Replayed gate output stays quiet, but each
 * failed cleanup step of a replay checkout reaches `onCleanupFailure` (see
 * {@link logCheckoutCleanup}) without changing the proof's outcome.
 */
async function replayPlanBlockers(
  root: string,
  plan: Plan,
  config: FactoryConfig,
  options: ReplayOptions,
): Promise<string[]> {
  const { signal, onCleanupFailure } = options
  const checkpoint = await loadCheckpoint(root, plan.slug)
  const proof: string[] = []
  if (!checkpoint || checkpoint.phase === "landed") {
    return proof
  }
  const recordPrefix = await planRecordPrefix(root, plan)
  await forEachSequentially(Object.entries(checkpoint.tasks), async ([id, progress]) => {
    signal?.throwIfAborted()
    if (progress.stage !== "failed") {
      return
    }
    const task = plan.tasks.find((candidate) => candidate.id === id)
    if (!task || task.status === "done") {
      return
    }
    const check = plan.executionChecks?.find((candidate) => candidate.tasks.includes(id))
    if (!check) {
      throw new Error(`Missing execution route for original plan blocker '${id}'`)
    }
    const commandEvidence: string[] = []
    try {
      await guardedCheckout(
        root,
        progress.branch,
        async (directory) => {
          // No prototype fixtures here: this is the exact preserved implementation.
          // Approved actions may add what the architect itself would create (such as an
          // initial lockfile) but never rewrite, delete or stage its tracked bytes.
          commandEvidence.push(...(await prove(check.actions ?? [], directory, noop, { signal })))
          const rewritten = await changedTrackedPaths(directory)
          if (rewritten.length > 0) {
            throw new Error(
              `Replay action changed the preserved implementation: ${rewritten.join(", ")}`,
            )
          }
          // Like the real task gate sweep, a replayed gate may write only ignored output.
          commandEvidence.push(
            ...(await prove(taskChecks(task, config), directory, noop, {
              signal,
              rejectCheckoutChanges: true,
            })),
          )
          await assertWitnessRecord(directory, recordPrefix)
        },
        { onCleanupFailure, scope: WITNESS_SCOPE },
      )
    } catch (error) {
      throw new Error(
        `Original plan blocker '${id}' (branch ${progress.branch}): ${errorMessage(error)}`,
        { cause: error },
      )
    }
    proof.push(
      `Original plan blocker '${id}': approved actions left tracked files unchanged and actual task gates passed against preserved implementation in a fresh checkout\n${commandEvidence.join("\n")}`,
    )
  })
  return proof
}

function integrationPreparation(plan: Plan): Gate[] {
  return [
    ...new Map(
      [
        ...(plan.setupChecks ?? []),
        ...plan.tasks.filter((task) => !task.gated).flatMap((task) => task.setupChecks ?? []),
      ].map((gate) => [JSON.stringify(gate), gate]),
    ).values(),
  ]
}

/** Default failure prefix of {@link prove}. */
const LIFECYCLE_PROOF_FAILURE = "Execution lifecycle proof failed"

/** Options of {@link prove}. */
interface ProveOptions {
  signal?: AbortSignal
  /** Fail a gate that changes project files or Git state; set only for real proof gates. */
  rejectCheckoutChanges?: boolean
  /** Prefix naming the failed sweep; defaults to {@link LIFECYCLE_PROOF_FAILURE}. */
  failure?: string
}

/**
 * Run `gates` freshly in `directory` and return their evidence, failing on the
 * first red gate with its output. `rejectCheckoutChanges` is set only for sweeps
 * that replay real proof gates; architect actions and witness commands may write
 * files. This is the single place lifecycle and feasibility sweeps bypass the
 * proof cache.
 */
async function prove(
  gates: Gate[],
  directory: string,
  log: (message: string) => void,
  options: ProveOptions = {},
): Promise<string[]> {
  const { failure: prefix = LIFECYCLE_PROOF_FAILURE, ...gateOptions } = options
  // Lifecycle evidence must actually execute, never reuse a prior product proof.
  const results = await runGates(
    gates.map((gate) => ({ ...gate, inputs: undefined })),
    directory,
    log,
    gateOptions,
  )
  const failure = results.find((result) => !result.passed)
  if (failure) {
    throw new Error(`${prefix}:\n${failure.output}`)
  }
  return results.map((result) => result.output)
}

async function seedFixtures(check: ExecutionCheck, directory: string): Promise<void> {
  await forEachSequentially(check.fixtures ?? [], async (fixture) => {
    // executionBaselineIssues already audited the source as a tracked regular file at this ref.
    const source = join(directory, fixture.source)
    await safeTarget(directory, fixture.target)
    const target = join(directory, fixture.target)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(source, target)
  })
}

/**
 * Refuse a fixture target that traverses a link, special file or regular file,
 * or that names an existing directory; failures cite only the plan-relative
 * target, never the disposable checkout path.
 */
async function safeTarget(directory: string, target: string): Promise<void> {
  const parts = target.split("/")
  await foldSequentially(parts, directory, async (parent, part, index) => {
    const path = join(parent, part)
    const info = await lstatIfPresent(path)
    if (!info) {
      return path
    }
    if (info.isSymbolicLink() || !(info.isDirectory() || info.isFile())) {
      throw new Error(`Execution fixture target traverses a link or special file: ${target}`)
    }
    const last = index === parts.length - 1
    if (!(last || info.isDirectory())) {
      throw new Error(`Execution fixture target traverses a non-directory: ${target}`)
    }
    if (last && !info.isFile()) {
      throw new Error(`Execution fixture target is not a regular file: ${target}`)
    }
    return path
  })
}

/**
 * Record the fresh checkout's exact bytes, mode and type of each distinct
 * cited constraint source before any fixture or action runs.
 */
function pinSources(directory: string, sources: string[]): Promise<SnapshotEntry[]> {
  return mapSequentially(new Set(sources), (path) => snapshotEntry(directory, path))
}

/**
 * Fail unless every pinned constraint source still matches the witness ref in
 * the index and working tree (a deletion, mode or type change is a diff) and
 * still has the exact bytes the fresh checkout wrote: Git's own comparison
 * applies clean filters and eol normalization, which could hide a rewrite.
 */
async function assertSourcesUnchanged(directory: string, pinned: SnapshotEntry[]): Promise<void> {
  if (pinned.length === 0) {
    return
  }
  const [tracked, current] = await Promise.all([
    changedTrackedPaths(
      directory,
      pinned.map((entry) => entry.path),
    ),
    pinSources(
      directory,
      pinned.map((entry) => entry.path),
    ),
  ])
  const rewritten = pinned
    .filter((entry, index) => JSON.stringify(entry) !== JSON.stringify(current[index]))
    .map((entry) => entry.path)
  const changed = [...new Set([...tracked, ...rewritten])].sort()
  if (changed.length > 0) {
    throw new Error(
      `Execution fixtures or actions changed constraint sources before they were proven: ${changed.join(", ")}`,
    )
  }
}

/**
 * Tracked paths (optionally limited to `paths`) whose index or working-tree
 * state differs from HEAD, including deletions, mode and type changes, each
 * named by its own path because rename detection is off. Untracked additions
 * are not reported. {@link SNAPSHOT_DIFF} still applies clean filters and eol
 * normalization, so exact source bytes are compared separately.
 */
async function changedTrackedPaths(directory: string, paths: string[] = []): Promise<string[]> {
  // Literal pathspecs: a cited `[id]` must never match a sibling file `i` as a glob.
  const names = ["--literal-pathspecs", ...SNAPSHOT_DIFF, "--name-only", "-z", "--no-renames"]
  const scope = ["HEAD", "--", ...paths]
  // Without --exit-code a name-only diff exits 0 whether or not paths differ.
  const results = await Promise.all([
    git(directory, [...names, ...scope]),
    git(directory, [...names, "--cached", ...scope]),
  ])
  const failed = results.find((result) => result.code !== 0)
  if (failed) {
    throw new Error(`Tracked source comparison failed: ${failed.stderr.trim()}`)
  }
  return [
    ...new Set(
      results
        .map((result) => result.stdout)
        .join("")
        .split("\0")
        .filter(Boolean),
    ),
  ].sort()
}

/**
 * Run witness, preflight or replay `work` in an {@link isolatedCheckout} of
 * `ref` while the source repository's shared refs, worktree registrations,
 * config, hooks and info stay fixed: a linked worktree writes those into the
 * common Git directory, where no checkout snapshot can see them. The checkout
 * is registered before the first read and removed after the last; a branch it
 * holds is never exempt as owned elsewhere, concurrent detached host
 * disposable checkouts rooted at any worktree of the repository (see
 * {@link sharedHostScratchRoot}) are never attributed to `work`, and the
 * options' `scope` names who ran it in a violation.
 */
function guardedCheckout<T>(
  root: string,
  ref: string,
  work: (directory: string) => Promise<T>,
  options: IsolatedCheckoutOptions,
): Promise<T> {
  const label = capitalized(options.scope)
  const guarded = async (directory: string) => {
    const [before, guardedPath, hostScratch] = await Promise.all([
      sharedGitState(root),
      realOrListedPath(directory),
      sharedHostScratchRoot(),
    ])
    const changesSince = (after: SharedGitState) =>
      sharedGitStateChanges(before, after, guardedPath, hostScratch)
    let result: T
    try {
      result = await work(directory)
    } catch (error) {
      // A failing command may still have mutated the source repository; report both.
      const changes = await sharedGitState(root).then(changesSince, () => [])
      if (changes.length === 0) {
        throw error
      }
      throw new Error(
        `${errorMessage(error)}\n${label} also changed shared Git state: ${changes.join("; ")}`,
        { cause: error },
      )
    }
    const changes = changesSince(await sharedGitState(root))
    if (changes.length > 0) {
      throw new Error(`${label} changed shared Git state: ${changes.join("; ")}`)
    }
    return result
  }
  return isolatedCheckout(root, ref, guarded, options)
}

/** A scope name with its first letter upper-cased, opening a violation message. */
function capitalized(scope: string): string {
  return scope.charAt(0).toUpperCase() + scope.slice(1)
}

async function assertWitnessRecord(directory: string, recordPrefix: string): Promise<void> {
  if (await planRecordsDirty(directory, recordPrefix)) {
    throw new Error("Execution witness changed the approved plan record")
  }
}

/** `git symbolic-ref -q` exit status meaning HEAD is detached. */
const DETACHED_HEAD = 1

/**
 * Report each failed cleanup step of a disposable checkout to `log`, naming
 * the checkout's `scope`, so a leaked checkout is observable; cleanup failures
 * are never thrown and never replace the checkout work's outcome.
 */
function logCheckoutCleanup(scope: string, log: (message: string) => void): CleanupFailure {
  return (step, error) => log(`${scope} checkout cleanup could not ${step}: ${errorMessage(error)}`)
}

/** Reporting options of {@link isolatedCheckout}. */
interface IsolatedCheckoutOptions {
  /** Receives each failed cleanup step; see {@link logCheckoutCleanup}. */
  onCleanupFailure: CleanupFailure
  /** Who used the checkout, naming the cause of a history or branch violation. */
  scope: string
}

/**
 * Host-owned disposable checkout of `ref`; no source checkout, index or branch
 * is changed. After `work` the checkout must still be detached at `ref`, and a
 * violation is reported under the caller's `scope` (such as "execution
 * witness" or "integration review"); when `work` itself fails, any violation
 * is appended to its error instead of replacing it. The checkout is
 * force-removed and pruned on every exit, and each failed cleanup step reaches
 * `onCleanupFailure` (see {@link logCheckoutCleanup}) instead of replacing the
 * work's result or error.
 */
async function isolatedCheckout<T>(
  root: string,
  ref: string,
  work: (directory: string) => Promise<T>,
  options: IsolatedCheckoutOptions,
): Promise<T> {
  const { onCleanupFailure, scope } = options
  const base = await revParse(root, ref)
  const label = capitalized(scope)
  // Hidden checkout hooks must not provision dependencies and conceal a missing approved setup route.
  // Unlike real task checkouts, witness checkouts never resume or reuse build output.
  return await withDisposableScratchCheckout(
    root,
    { ref: base, name: "lifecycle", onCleanupFailure },
    async (checkout) => {
      let result: T
      try {
        result = await work(checkout)
      } catch (error) {
        const violations = await checkoutViolations(checkout, base, label).catch(() => [])
        if (violations.length === 0) {
          throw error
        }
        throw new Error(`${errorMessage(error)}\n${violations.join("\n")}`, { cause: error })
      }
      const violations = await checkoutViolations(checkout, base, label)
      if (violations.length > 0) {
        throw new Error(violations.join("\n"))
      }
      return result
    },
  )
}

/**
 * Every way the disposable checkout left its pinned state, in check order:
 * new history first, then a HEAD that is no longer detached, since switching
 * onto a branch, even at the same commit, created or moved that branch in the
 * shared repository. Each read is independent, so one failed read cannot hide
 * the other violation.
 */
async function checkoutViolations(
  checkout: string,
  base: string,
  label: string,
): Promise<string[]> {
  const [head, symbolic] = await Promise.all([
    revParse(checkout, "HEAD").then(
      (oid) => {
        if (oid === base) {
          return
        }
        return `${label} changed Git history`
      },
      (error: unknown) => `${label} checkout history cannot be inspected: ${errorMessage(error)}`,
    ),
    git(checkout, ["symbolic-ref", "-q", "HEAD"]),
  ])
  let issues: string[]
  if (head === undefined) {
    issues = []
  } else {
    issues = [head]
  }
  if (symbolic.code === 0) {
    issues.push(`${label} checked out branch ${symbolic.stdout.trim()} in its disposable checkout`)
  } else if (symbolic.code !== DETACHED_HEAD) {
    issues.push(`${label} checkout HEAD cannot be inspected: ${symbolic.stderr.trim()}`)
  }
  return issues
}

export {
  guardedCheckout,
  isolatedCheckout,
  logCheckoutCleanup,
  prove,
  replayPlanBlockers,
  runExecutionChecks,
  WITNESS_SCOPE,
}
