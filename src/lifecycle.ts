import { copyFile, lstat, mkdir, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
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
import { gitOk, revParse } from "./git.ts"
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
    await isolatedCheckout(root, witnessRef, async (directory) => {
      await seedFixtures(check, directory)
      commandEvidence.push(...(await prove(check.actions ?? [], directory, log, signal)))
      const setup = integration ? integrationPreparation(plan) : tasks[0]!.setupChecks
      const constraints = applicableConstraints(check, new Set(tasks.map((task) => task.id)))
      await constraints.reduce(async (priorConstraint, constraint) => {
        await priorConstraint
        await constraint.sources.reduce(async (prior, source) => {
          await prior
          await gitOk(directory, ["cat-file", "-e", `HEAD:${source}`])
          if (!(await lstat(join(directory, source))).isFile())
            throw new Error(`Constraint source must be a tracked regular file: ${source}`)
        }, Promise.resolve())
      }, Promise.resolve())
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
    })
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
    await isolatedCheckout(root, progress.branch, async (directory) => {
      // No prototype fixtures here: this is the exact preserved implementation.
      commandEvidence.push(
        ...(await prove(check.actions ?? [], directory, () => undefined, signal)),
      )
      commandEvidence.push(
        ...(await prove(taskChecks(task, config), directory, () => undefined, signal)),
      )
      await assertWitnessRecord(directory, recordPrefix)
    })
    proof.push(
      `Original plan blocker '${id}': approved actions/setup and actual task gates passed against preserved implementation in a fresh checkout\n${commandEvidence.join("\n")}`,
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
      throw new Error("Execution fixture source must be a regular file")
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

async function assertWitnessRecord(directory: string, recordPrefix: string): Promise<void> {
  if ((await gitOk(directory, ["status", "--porcelain", "--", recordPrefix])) !== "")
    throw new Error("Execution witness changed the approved plan record")
}

let worktreeMutations: Promise<void> = Promise.resolve()

/** Git worktree metadata is shared; serialize registration/removal while review work runs concurrently. */
function serializedWorktree<T>(work: () => Promise<T>): Promise<T> {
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
