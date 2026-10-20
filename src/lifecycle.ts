import { copyFile, lstat, mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  lstatIfPresent,
  realOrListedPath,
  SNAPSHOT_DIFF,
  type SnapshotEntry,
  sharedGitState,
  sharedGitStateChanges,
  snapshotEntry,
} from "./checkoutSnapshot.ts"
import { loadCheckpoint } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { type ExecutionBaselineOptions, executionBaselineIssues } from "./executionBaseline.ts"
import {
  applicableConstraints,
  executionIssue,
  INTEGRATION_EXECUTION,
  planRecordPrefix,
} from "./executionContract.ts"
import { runGates } from "./gates.ts"
import { type CleanupFailure, git, gitOk, revParse, withDisposableScratchCheckout } from "./git.ts"
import { ignoreMessage } from "./noop.ts"
import { pendingTasks, taskChecks } from "./planChecks.ts"
import { foldSequentially, forEachSequentially, mapSequentially } from "./sequential.ts"
import type { ExecutionCheck, ExecutionConstraint, FactoryConfig, Gate, Plan } from "./types.ts"

/** Exercise pending task routes on accepted prerequisites and integration feasibility on its approved baseline, not product acceptance. */
export async function runExecutionChecks(
  root: string,
  plan: Plan,
  log: (message: string) => void,
  // Execution witnesses never accept plan-owned working-tree files as sources.
  options: Omit<ExecutionBaselineOptions, "allowPlanWorkingTree"> = {},
): Promise<string[]> {
  const { signal, baselineRef = "HEAD" } = options
  signal?.throwIfAborted()
  const recordPrefix = await planRecordPrefix(root, plan)
  const issue = executionIssue(plan, recordPrefix)
  if (issue) throw new Error(issue)
  const baselineIssues = await executionBaselineIssues(root, plan, options)
  if (baselineIssues.length > 0) throw new Error(baselineIssues.join("\n"))
  const proof: string[] = []
  await forEachSequentially(plan.executionChecks ?? [], async (check) => {
    signal?.throwIfAborted()
    const tasks = pendingTasks(plan).filter((task) => check.tasks.includes(task.id))
    const integration = check.tasks.includes(INTEGRATION_EXECUTION)
    if (!(tasks.length || integration)) return
    const witnessRef = integration ? (options.integrationBaselineRef ?? baselineRef) : baselineRef
    const route: WitnessRoute = {
      check,
      setup: integration ? integrationPreparation(plan) : tasks[0]!.setupChecks,
      constraints: applicableConstraints(check, new Set(tasks.map((task) => task.id))),
      recordPrefix,
      log,
      signal,
    }
    // Integration feasibility was approved before the product existed; final acceptance
    // separately runs the real integration gates on the preserved implementation.
    const commandEvidence = await isolatedCheckout(
      root,
      witnessRef,
      (directory) =>
        guardSharedGitState(root, () => proveWitnessRoute(directory, route), directory),
      logCheckoutCleanup("execution witness", log),
    )
    const evidence = `Execution '${check.name}': ${check.role}; ${integration ? "integration" : `${tasks.length} pending task(s)`}; approved setup + execution witness passed in a fresh checkout\n${commandEvidence.join("\n")}`
    log(evidence)
    proof.push(evidence)
  })
  return proof
}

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
  if (gates.length > 0)
    evidence.push(...(await prove(gates, directory, log, { signal, rejectCheckoutChanges: true })))
  await assertSourcesUnchanged(directory, sources)
  evidence.push(
    ...(await prove([{ ...check, setup: gates.length > 0 ? undefined : setup }], directory, log, {
      signal,
    })),
  )
  await assertWitnessRecord(directory, recordPrefix)
  return evidence
}

/** Reproduce structural failures against preserved implementation, not a substitute compatibility program. */
export async function replayPlanBlockers(
  root: string,
  plan: Plan,
  config: FactoryConfig,
  signal?: AbortSignal,
): Promise<string[]> {
  const checkpoint = await loadCheckpoint(root, plan.slug)
  const proof: string[] = []
  if (!checkpoint || checkpoint.phase === "landed") return proof
  const recordPrefix = await planRecordPrefix(root, plan)
  await forEachSequentially(Object.entries(checkpoint.tasks), async ([id, progress]) => {
    signal?.throwIfAborted()
    if (progress.stage !== "failed") return
    const task = plan.tasks.find((candidate) => candidate.id === id)
    if (!task || task.status === "done") return
    const check = plan.executionChecks?.find((candidate) => candidate.tasks.includes(id))
    if (!check) throw new Error(`Missing execution route for original plan blocker '${id}'`)
    const commandEvidence: string[] = []
    try {
      await isolatedCheckout(root, progress.branch, (directory) =>
        guardSharedGitState(
          root,
          async () => {
            // No prototype fixtures here: this is the exact preserved implementation.
            // Approved actions may add what the architect itself would create (such as an
            // initial lockfile) but never rewrite, delete or stage its tracked bytes.
            commandEvidence.push(
              ...(await prove(check.actions ?? [], directory, ignoreMessage, { signal })),
            )
            const rewritten = await changedTrackedPaths(directory)
            if (rewritten.length > 0)
              throw new Error(
                `Replay action changed the preserved implementation: ${rewritten.join(", ")}`,
              )
            // Like the real task gate sweep, a replayed gate may write only ignored output.
            commandEvidence.push(
              ...(await prove(taskChecks(task, config), directory, ignoreMessage, {
                signal,
                rejectCheckoutChanges: true,
              })),
            )
            await assertWitnessRecord(directory, recordPrefix)
          },
          directory,
        ),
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

/**
 * Run `gates` freshly in `directory` and return their evidence, failing on the
 * first red gate. `rejectCheckoutChanges` is set only for sweeps that replay
 * real proof gates; architect actions and witness commands may write files.
 */
async function prove(
  gates: Gate[],
  directory: string,
  log: (message: string) => void,
  options: { signal?: AbortSignal; rejectCheckoutChanges?: boolean } = {},
): Promise<string[]> {
  // Lifecycle evidence must actually execute, never reuse a prior product proof.
  const results = await runGates(
    gates.map((gate) => ({ ...gate, inputs: undefined })),
    directory,
    log,
    options,
  )
  const failure = results.find((result) => !result.passed)
  if (failure) throw new Error(`Execution lifecycle proof failed:\n${failure.output}`)
  return results.map((result) => result.output)
}

async function seedFixtures(check: ExecutionCheck, directory: string): Promise<void> {
  await forEachSequentially(check.fixtures ?? [], async (fixture) => {
    const source = join(directory, fixture.source)
    // Require a tracked, literal plan artifact rather than a warm machine-local file.
    await gitOk(directory, ["cat-file", "-e", `HEAD:${fixture.source}`])
    if (!(await lstat(source)).isFile())
      throw new Error(`Execution fixture source must be a regular file: ${fixture.source}`)
    await safeTarget(directory, fixture.target)
    const target = join(directory, fixture.target)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(source, target)
  })
}

async function safeTarget(directory: string, target: string): Promise<void> {
  await foldSequentially(target.split("/"), directory, async (parent, part) => {
    const path = join(parent, part)
    const info = await lstatIfPresent(path)
    if (info?.isSymbolicLink() || (info && !info.isDirectory() && !info.isFile()))
      throw new Error("Execution fixture target traverses a link or special file")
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
  if (pinned.length === 0) return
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
  if (changed.length > 0)
    throw new Error(
      `Execution fixtures or actions changed constraint sources before they were proven: ${changed.join(", ")}`,
    )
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
  if (failed) throw new Error(`Tracked source comparison failed: ${failed.stderr.trim()}`)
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
 * Run witness commands while the source repository's shared refs, config,
 * hooks and info stay fixed: a linked worktree writes those into the common
 * Git directory, where no checkout snapshot can see them.
 */
export async function guardSharedGitState<T>(
  root: string,
  work: () => Promise<T>,
  guarded?: string,
): Promise<T> {
  // A branch the guarded checkout itself checks out is never exempt as owned elsewhere.
  const [before, guardedPath] = await Promise.all([
    sharedGitState(root),
    guarded === undefined ? undefined : realOrListedPath(guarded),
  ])
  const result = await work()
  const changes = sharedGitStateChanges(before, await sharedGitState(root), guardedPath)
  if (changes.length)
    throw new Error(`Execution witness changed shared Git state: ${changes.join("; ")}`)
  return result
}

async function assertWitnessRecord(directory: string, recordPrefix: string): Promise<void> {
  // Explicit flags, so status.showUntrackedFiles or rename detection cannot hide an addition.
  const status = ["status", "--porcelain=v1", "--untracked-files=all", "--no-renames"]
  if ((await gitOk(directory, ["--literal-pathspecs", ...status, "--", recordPrefix])) !== "")
    throw new Error("Execution witness changed the approved plan record")
}

/** `git symbolic-ref -q` exit status meaning HEAD is detached. */
const DETACHED_HEAD = 1

/**
 * Report each failed cleanup step of a disposable checkout to `log`, naming
 * the checkout's `scope`, so a leaked checkout is observable; cleanup failures
 * are never thrown and never replace the checkout work's outcome.
 */
export function logCheckoutCleanup(scope: string, log: (message: string) => void): CleanupFailure {
  return (step, error) => log(`${scope} checkout cleanup could not ${step}: ${errorMessage(error)}`)
}

/**
 * Host-owned disposable checkout for lifecycle proofs; no source checkout,
 * index or branch is changed. The checkout is force-removed and pruned on
 * every exit, and each failed cleanup step reaches `onCleanupFailure` (see
 * {@link logCheckoutCleanup}) instead of replacing the work's result or error.
 */
export async function isolatedCheckout<T>(
  root: string,
  ref: string,
  work: (directory: string) => Promise<T>,
  onCleanupFailure?: CleanupFailure,
): Promise<T> {
  const base = await revParse(root, ref)
  // Hidden checkout hooks must not provision dependencies and conceal a missing approved setup route.
  // Unlike real task checkouts, witness checkouts never resume or reuse build output.
  return await withDisposableScratchCheckout(
    root,
    { ref: base, name: "lifecycle", onCleanupFailure },
    async (checkout) => {
      const result = await work(checkout)
      if ((await revParse(checkout, "HEAD")) !== base)
        throw new Error("Execution witness changed Git history")
      await assertDetached(checkout)
      return result
    },
  )
}

/**
 * Fail unless the disposable checkout is still detached: a witness that
 * switched it onto a branch, even at the same commit, created or moved that
 * branch in the shared repository.
 */
async function assertDetached(checkout: string): Promise<void> {
  const head = await git(checkout, ["symbolic-ref", "-q", "HEAD"])
  if (head.code === DETACHED_HEAD) return
  throw new Error(
    head.code === 0
      ? `Execution witness checked out branch ${head.stdout.trim()} in its disposable checkout`
      : `Execution witness checkout HEAD cannot be inspected: ${head.stderr.trim()}`,
  )
}
