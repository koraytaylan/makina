import { loadCheckpoint } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { type ExecutionBaselineOptions, executionBaselineIssues } from "./executionBaseline.ts"
import { applicableConstraints, executionIssue, planRecordPrefix } from "./executionContract.ts"
import { INTEGRATION_EXECUTION } from "./executionFields.ts"
import type { CleanupFailure } from "./gitWorktree.ts"
import { logCheckoutCleanup } from "./lifecycle.ts"
import {
  assertSourcesUnchanged,
  assertWitnessRecord,
  changedTrackedPaths,
  guardedCheckout,
  pinSources,
  prove,
  seedFixtures,
} from "./lifecycleProof.ts"
import { noop } from "./noop.ts"
import { pendingTasks, taskChecks } from "./planChecks.ts"
import { forEachSequentially } from "./sequential.ts"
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

export { replayPlanBlockers, runExecutionChecks, WITNESS_SCOPE }
