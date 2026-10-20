import { copyFile, lstat, mkdir, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { sharedGitState, sharedGitStateChanges } from "./checkoutSnapshot.ts"
import { loadCheckpoint } from "./checkpoint.ts"
import { buildDirectory, executionEnvironment } from "./execution.ts"
import { executionBaselineIssues } from "./executionBaseline.ts"
import {
  applicableConstraints,
  executionIssue,
  INTEGRATION_EXECUTION,
  pendingTasks,
  planRecordPrefix,
} from "./executionContract.ts"
import { runGates } from "./gates.ts"
import { git, gitOk, revParse } from "./git.ts"
import { noop } from "./noop.ts"
import { taskChecks } from "./planChecks.ts"
import type { ExecutionCheck, FactoryConfig, Gate, Plan } from "./types.ts"

/** Exercise pending task routes on accepted prerequisites and integration feasibility on its approved baseline, not product acceptance. */
export async function runExecutionChecks(
  root: string,
  plan: Plan,
  log: (message: string) => void,
  options: { signal?: AbortSignal; baselineRef?: string; integrationBaselineRef?: string } = {},
): Promise<string[]> {
  const { signal, baselineRef = "HEAD" } = options
  signal?.throwIfAborted()
  const recordPrefix = await planRecordPrefix(root, plan)
  const issue = executionIssue(plan, recordPrefix)
  if (issue) throw new Error(issue)
  const baselineIssues = await executionBaselineIssues(root, plan, options)
  if (baselineIssues.length > 0) throw new Error(baselineIssues.join("\n"))
  const proof: string[] = []
  await (plan.executionChecks ?? []).reduce(async (previous, check) => {
    await previous
    signal?.throwIfAborted()
    const tasks = pendingTasks(plan).filter((task) => check.tasks.includes(task.id))
    const integration = check.tasks.includes(INTEGRATION_EXECUTION)
    if (!(tasks.length || integration)) return
    const commandEvidence: string[] = []
    const witnessRef = integration ? (options.integrationBaselineRef ?? baselineRef) : baselineRef
    // Integration feasibility was approved before the product existed; final acceptance
    // separately runs the real integration gates on the preserved implementation.
    await isolatedCheckout(root, witnessRef, (directory) =>
      guardSharedGitState(root, async () => {
        await seedFixtures(check, directory)
        commandEvidence.push(...(await prove(check.actions ?? [], directory, log, signal)))
        const setup = integration ? integrationPreparation(plan) : tasks[0]!.setupChecks
        const constraints = applicableConstraints(check, new Set(tasks.map((task) => task.id)))
        // Existence and regular-file mode at this ref are audited by executionBaselineIssues;
        // here the constraints must still prove the cited baseline bytes, not a seeded prototype.
        await assertSourcesUnchanged(
          directory,
          constraints.flatMap((constraint) => constraint.sources),
        )
        const gates = constraints.flatMap((constraint) =>
          constraint.checks.map((gate) => ({
            ...gate,
            name: `${constraint.task}/${constraint.name}/${gate.name}`,
            setup,
          })),
        )
        commandEvidence.push(
          ...(await prove([{ ...check, setup }, ...gates], directory, log, signal)),
        )
        await assertWitnessRecord(directory, recordPrefix)
      }),
    )
    const evidence = `Execution '${check.name}': ${check.role}; ${integration ? "integration" : `${tasks.length} pending task(s)`}; approved setup + execution witness passed in a fresh checkout\n${commandEvidence.join("\n")}`
    log(evidence)
    proof.push(evidence)
  }, Promise.resolve())
  return proof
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
  await Object.entries(checkpoint.tasks).reduce(async (previous, [id, progress]) => {
    await previous
    signal?.throwIfAborted()
    if (progress.stage !== "failed") return
    const task = plan.tasks.find((candidate) => candidate.id === id)
    if (!task || task.status === "done") return
    const check = plan.executionChecks?.find((candidate) => candidate.tasks.includes(id))
    if (!check) throw new Error(`Missing execution route for original plan blocker '${id}'`)
    const commandEvidence: string[] = []
    try {
      await isolatedCheckout(root, progress.branch, (directory) =>
        guardSharedGitState(root, async () => {
          // No prototype fixtures here: this is the exact preserved implementation.
          // Approved actions may add what the architect itself would create (such as an
          // initial lockfile) but never rewrite, delete or stage its tracked bytes.
          commandEvidence.push(
            ...(await prove(check.actions ?? [], directory, () => undefined, signal)),
          )
          const rewritten = await changedTrackedPaths(directory)
          if (rewritten.length > 0)
            throw new Error(
              `Replay action changed the preserved implementation: ${rewritten.join(", ")}`,
            )
          commandEvidence.push(
            ...(await prove(taskChecks(task, config), directory, () => undefined, signal)),
          )
          await assertWitnessRecord(directory, recordPrefix)
        }),
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`Original plan blocker '${id}' (branch ${progress.branch}): ${message}`, {
        cause: error,
      })
    }
    proof.push(
      `Original plan blocker '${id}': approved actions left tracked files unchanged and actual task gates passed against preserved implementation in a fresh checkout\n${commandEvidence.join("\n")}`,
    )
  }, Promise.resolve())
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

async function prove(
  gates: Gate[],
  directory: string,
  log: (message: string) => void,
  signal?: AbortSignal,
): Promise<string[]> {
  // Lifecycle evidence must actually execute, never reuse a prior product proof.
  const results = await runGates(
    gates.map((gate) => ({ ...gate, inputs: undefined })),
    directory,
    log,
    { signal },
  )
  const failure = results.find((result) => !result.passed)
  if (failure) throw new Error(`Execution lifecycle proof failed:\n${failure.output}`)
  return results.map((result) => result.output)
}

async function seedFixtures(check: ExecutionCheck, directory: string): Promise<void> {
  await (check.fixtures ?? []).reduce(async (previous, fixture) => {
    await previous
    const source = join(directory, fixture.source)
    // Require a tracked, literal plan artifact rather than a warm machine-local file.
    await gitOk(directory, ["cat-file", "-e", `HEAD:${fixture.source}`])
    if (!(await lstat(source)).isFile())
      throw new Error(`Execution fixture source must be a regular file: ${fixture.source}`)
    await safeTarget(directory, fixture.target)
    const target = join(directory, fixture.target)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(source, target)
  }, Promise.resolve())
}

async function safeTarget(directory: string, target: string): Promise<void> {
  await target.split("/").reduce(async (previous, part) => {
    const path = join(await previous, part)
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    if (info?.isSymbolicLink() || (info && !info.isDirectory() && !info.isFile()))
      throw new Error("Execution fixture target traverses a link or special file")
    return path
  }, Promise.resolve(directory))
}

/**
 * Fail unless every cited constraint source still matches the witness ref
 * after fixtures and architect actions ran; a deletion or type change is a diff.
 */
async function assertSourcesUnchanged(directory: string, sources: string[]): Promise<void> {
  const paths = [...new Set(sources)]
  if (paths.length === 0) return
  const changed = await changedTrackedPaths(directory, paths)
  if (changed.length > 0)
    throw new Error(
      `Execution fixtures or actions changed constraint sources before they were proven: ${changed.join(", ")}`,
    )
}

/**
 * Tracked paths (optionally limited to `paths`) whose index or working-tree
 * state differs from HEAD, including deletions, mode and type changes.
 * Untracked additions are not reported.
 */
async function changedTrackedPaths(directory: string, paths: string[] = []): Promise<string[]> {
  const scope = ["HEAD", "--", ...paths]
  const [worktree, index] = await Promise.all([
    git(directory, [...SOURCE_DIFF, "--quiet", ...scope]),
    git(directory, [...SOURCE_DIFF, "--quiet", "--cached", ...scope]),
  ])
  for (const result of [worktree, index]) {
    if (result.code !== 0 && result.code !== DIFF_FOUND)
      throw new Error(`Tracked source comparison failed: ${result.stderr.trim()}`)
  }
  if (worktree.code === 0 && index.code === 0) return []
  const [unstaged, staged] = await Promise.all([
    gitOk(directory, [...SOURCE_DIFF, "--name-only", "-z", ...scope]),
    gitOk(directory, [...SOURCE_DIFF, "--name-only", "-z", "--cached", ...scope]),
  ])
  return [...new Set(`${unstaged}${staged}`.split("\0").filter(Boolean))].sort()
}

/**
 * Run witness commands while the source repository's shared refs, config,
 * hooks and info stay fixed: a linked worktree writes those into the common
 * Git directory, where no checkout snapshot can see them.
 */
export async function guardSharedGitState<T>(root: string, work: () => Promise<T>): Promise<T> {
  const before = await sharedGitState(root)
  const result = await work()
  const changes = sharedGitStateChanges(before, await sharedGitState(root))
  if (changes.length)
    throw new Error(`Execution witness changed shared Git state: ${changes.join("; ")}`)
  return result
}

async function assertWitnessRecord(directory: string, recordPrefix: string): Promise<void> {
  if ((await gitOk(directory, ["status", "--porcelain", "--", recordPrefix])) !== "")
    throw new Error("Execution witness changed the approved plan record")
}

/** `git diff --quiet` exit status meaning differences were found. */
const DIFF_FOUND = 1
/** Byte-level comparison that repository configuration cannot redirect to programs or filters. */
const SOURCE_DIFF = ["diff", "--no-ext-diff", "--no-textconv"]

let worktreeMutations: Promise<void> = Promise.resolve()

/**
 * Git worktree metadata is shared by every checkout of a repository: run each
 * registration or removal in series with all others in this process, so
 * factory, review, lifecycle and approval checkouts never race on it. A failed
 * step never blocks the queue.
 */
export function serializedWorktree<T>(work: () => Promise<T>): Promise<T> {
  const next = worktreeMutations.then(work, work)
  worktreeMutations = next.then(noop, noop)
  return next
}

/** Host-owned disposable checkout for lifecycle proofs; no source checkout, index or branch is changed. */
export async function isolatedCheckout<T>(
  root: string,
  ref: string,
  work: (directory: string) => Promise<T>,
): Promise<T> {
  const base = await revParse(root, ref)
  const environment = await executionEnvironment(root)
  const directory = join(environment.variables.TMPDIR!, "lifecycle")
  let attached = false
  try {
    // Hidden checkout hooks must not provision dependencies and conceal a missing approved setup route.
    await serializedWorktree(() =>
      gitOk(root, [
        "-c",
        "core.hooksPath=/dev/null",
        "worktree",
        "add",
        "--detach",
        directory,
        base,
      ]),
    )
    attached = true
    const result = await work(directory)
    if ((await revParse(directory, "HEAD")) !== base)
      throw new Error("Execution witness changed Git history")
    return result
  } finally {
    try {
      await serializedWorktree(async () => {
        if (attached) await gitOk(root, ["worktree", "remove", "--force", directory]).catch(noop)
        // A failed add can leave a registered or partial checkout; remove the
        // disposable directory and prune its metadata in every exit path.
        await rm(directory, { recursive: true, force: true }).catch(noop)
        await gitOk(root, ["worktree", "prune"]).catch(noop)
      })
    } finally {
      try {
        await environment.dispose()
      } finally {
        // Unlike real task checkouts, witness checkouts never resume or reuse build output.
        await rm(buildDirectory(directory), { recursive: true, force: true })
      }
    }
  }
}
