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
import { mapBounded } from "./sequential.ts"
import type { ExecutionCheck, ExecutionConstraint, Gate, Plan, Task } from "./types.ts"

/** Concurrent fresh-checkout execution witness routes per check sweep. */
const WITNESS_CONCURRENCY = 4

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
  const active = (plan.executionChecks ?? []).flatMap((check) => {
    const tasks = pendingTasks(plan).filter((task) => check.tasks.includes(task.id))
    const integration = check.tasks.includes(INTEGRATION_EXECUTION)
    if (!(tasks.length > 0 || integration)) {
      return []
    }
    return [{ check, tasks, integration }]
  })
  return mapBounded(
    active,
    WITNESS_CONCURRENCY,
    async ({ check, tasks, integration }, _index, itemSignal) => {
      itemSignal.throwIfAborted()
      let witnessRef = baselineRef
      if (integration) {
        witnessRef = options.integrationBaselineRef ?? baselineRef
      }
      const route: WitnessRoute = {
        check,
        setup: setupChoice(plan, tasks, integration, check.name),
        constraints: applicableConstraints(check, new Set(tasks.map((task) => task.id))),
        recordPrefix,
        log,
        signal: itemSignal,
        onProgress,
      }
      // Integration feasibility was approved before the product existed; final acceptance
      // separately runs the real integration gates on the preserved implementation.
      const commandEvidence = await guardedCheckout(
        root,
        witnessRef,
        (directory) => proveWitnessRoute(directory, route),
        { onCleanupFailure, scope: WITNESS_SCOPE },
      )
      let choice2 = `${tasks.length} pending task(s)`
      if (integration) {
        choice2 = "integration"
      }
      const evidence = `Execution '${check.name}': ${check.role}; ${choice2}; approved setup + execution witness passed in a fresh checkout\n${commandEvidence.join("\n")}`
      log(evidence)
      return evidence
    },
    { parent: signal },
  )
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
  onProgress: GateRunOptions["onProgress"]
}

/**
 * Seed fixtures and run architect actions, then prove every constraint on the
 * fresh checkout's exact cited bytes before the witness command runs.
 * Constraint checks prove baseline API, policy or bounds and must not write
 * project files, so one constraint can never rewrite another's source before
 * it is proven; only the witness command may write output.
 */
async function proveWitnessRoute(directory: string, route: WitnessRoute): Promise<string[]> {
  const { check, setup, constraints, recordPrefix, log, signal, onProgress } = route
  // Existence and regular-file mode at this ref are audited by executionBaselineIssues;
  // here the constraints must still prove the fresh checkout's bytes, not a seeded prototype.
  const sources = await pinSources(
    directory,
    constraints.flatMap((constraint) => constraint.sources),
  )
  await seedFixtures(check, directory)
  const evidence = await prove(check.actions ?? [], directory, log, { signal, onProgress })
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
    evidence.push(
      ...(await prove(gates, directory, log, {
        signal,
        onProgress,
        rejectCheckoutChanges: true,
      })),
    )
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
      onProgress,
    })),
  )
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

export { runExecutionChecks, WITNESS_SCOPE }
