import { type ExecutionBaselineOptions, executionBaselineIssues } from "./executionBaseline.ts"
import { applicableConstraints, executionIssue, planRecordPrefix } from "./executionContract.ts"
import { INTEGRATION_EXECUTION } from "./executionFields.ts"
import type { GateRunOptions } from "./gateResult.ts"
import type { CleanupFailure } from "./gitWorktree.ts"
import { logCheckoutCleanup } from "./lifecycle.ts"
import {
  assertSourcesUnchanged,
  assertWitnessRecord,
  guardedCheckout,
  pinSources,
  prove,
  seedFixtures,
} from "./lifecycleProof.ts"
import { pendingTasks } from "./planChecks.ts"
import { forEachSequentially } from "./sequential.ts"
import type { ExecutionCheck, Gate, Plan } from "./types.ts"

/**
 * Options of {@link runExecutionChecks}; execution witnesses never accept
 * plan-owned working-tree files as sources.
 */
type ExecutionCheckOptions = Omit<ExecutionBaselineOptions, "allowPlanWorkingTree"> &
  Pick<GateRunOptions, "onProgress"> & {
    /**
     * Receives each failed witness checkout cleanup step; defaults to reporting
     * it to `log` (see {@link logCheckoutCleanup}), so a caller that silences
     * gate output can still observe a leaked checkout.
     */
    onCleanupFailure?: CleanupFailure
  }

/** The same prepared gates drive both witness execution and readiness reuse. */
interface WitnessRoute {
  check: ExecutionCheck
  integration: boolean
  taskCount: number
  sources: string[]
  gates: Gate[]
}

function witnessRoutes(plan: Plan): WitnessRoute[] {
  const pending = pendingTasks(plan)
  const pendingIds = new Set(pending.map((task) => task.id))
  return (plan.executionChecks ?? []).flatMap((check) => {
    const tasks = pending.filter((task) => check.tasks.includes(task.id))
    const integration = check.tasks.includes(INTEGRATION_EXECUTION)
    let setup = tasks[0]?.setupChecks
    if (integration) {
      setup = integrationPreparation(plan)
    } else if (tasks.length === 0) {
      return []
    }
    const constraints = applicableConstraints(check, pendingIds)
    const gates = constraints.flatMap((constraint) =>
      constraint.checks.map((gate) => ({
        ...gate,
        name: `${constraint.task}/${constraint.name}/${gate.name}`,
        setup,
      })),
    )
    // The approved setup runs once, with the first sweep that carries it.
    const witness = { ...check, setup }
    if (gates.length > 0) {
      witness.setup = undefined
    }
    return [
      {
        check: witness,
        integration,
        taskCount: tasks.length,
        sources: constraints.flatMap((constraint) => constraint.sources),
        gates,
      },
    ]
  })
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
    onProgress,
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
  // Witness checkouts share the repository's refs and worktree list: guardedCheckout and
  // preparationState audit those shared repository views across each witness, so routes run
  // sequentially rather than cross-contaminating each other's shared-Git checks.
  const proof: string[] = []
  await forEachSequentially(witnessRoutes(plan), async (route) => {
    signal?.throwIfAborted()
    const { check, integration, taskCount } = route
    let witnessRef = baselineRef
    let scope = `${taskCount} pending task(s)`
    if (integration) {
      witnessRef = options.integrationBaselineRef ?? baselineRef
      scope = "integration"
    }
    // Integration feasibility was approved before the product existed; final acceptance
    // separately runs the real integration gates on the preserved implementation.
    const commandEvidence = await guardedCheckout(
      root,
      witnessRef,
      (directory) => proveWitnessRoute(directory, route, { recordPrefix, log, signal, onProgress }),
      { onCleanupFailure, scope: WITNESS_SCOPE },
    )
    const evidence = `Execution '${check.name}': ${check.role}; ${scope}; approved setup + execution witness passed in a fresh checkout\n${commandEvidence.join("\n")}`
    log(evidence)
    proof.push(evidence)
  })
  return proof
}

/** Disposable checkout scope of execution witnesses and replayed plan blockers. */
const WITNESS_SCOPE = "execution witness"

interface WitnessOptions {
  recordPrefix: string
  log: (message: string) => void
  signal: AbortSignal | undefined
  onProgress: GateRunOptions["onProgress"]
}

/**
 * Seed fixtures and run architect actions, then prove every constraint on the
 * fresh checkout's exact cited bytes before the witness command runs.
 * Constraint checks prove baseline API, policy or bounds and must not write
 * project files, so one constraint can never rewrite another's source before
 * it is proven; only the witness command may write output.
 */
async function proveWitnessRoute(
  directory: string,
  { check, sources, gates }: WitnessRoute,
  { recordPrefix, log, signal, onProgress }: WitnessOptions,
): Promise<string[]> {
  // Existence and regular-file mode at this ref are audited by executionBaselineIssues;
  // here the constraints must still prove the fresh checkout's bytes, not a seeded prototype.
  const pinned = await pinSources(directory, sources)
  await seedFixtures(check, directory)
  const evidence = await prove(check.actions ?? [], directory, log, { signal, onProgress })
  await assertSourcesUnchanged(directory, pinned)
  if (gates.length > 0) {
    evidence.push(
      ...(await prove(gates, directory, log, {
        signal,
        onProgress,
        rejectCheckoutChanges: true,
      })),
    )
  }
  await assertSourcesUnchanged(directory, pinned)
  evidence.push(...(await prove([check], directory, log, { signal, onProgress })))
  await assertWitnessRecord(directory, recordPrefix)
  return evidence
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

export { runExecutionChecks, WITNESS_SCOPE, witnessRoutes }
