import { isDeepStrictEqual } from "node:util"
import { parseGate } from "./configGates.ts"
import { errorMessage } from "./errorMessage.ts"
import type { FactoryConfig, Gate, Plan, Task } from "./types.ts"

const NO_OP_COMMAND = /^(?:true|:|exit\s+0)\s*;?$/u
const FACTORY_CONFIGURATION = "factory configuration"

/**
 * Parse approval-bound commands; packet location, never a worker, assigns their scope.
 * @param field The authored key being parsed, so every error names the key the author wrote.
 */
function parsePlanChecks(
  value: unknown,
  scope: "task" | "integration",
  field = "checks",
): Gate[] | undefined {
  if (value === undefined) {
    return undefined
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${field} must be a non-empty list of named executable proofs`)
  }
  const gates = value.map((raw, index) => {
    const gate = parseGate(raw, index, field)
    if (gate.scope !== undefined && gate.scope !== scope) {
      throw new Error(`${field}[${index}] (${gate.name}) in this document must have ${scope} scope`)
    }
    if (NO_OP_COMMAND.test(gate.command.trim())) {
      throw new Error(
        `${field}[${index}] (${gate.name}) must prove an outcome, not run a no-op command`,
      )
    }
    return { ...gate, scope }
  })
  const repeated = repeatedNames(gates)
  if (repeated.length > 0) {
    const names = repeated.map((name) => `'${name}'`).join(", ")
    throw new Error(`${field} must have unique names within their document; repeated: ${names}`)
  }
  return gates
}

/** Every name declared more than once, each listed once in first-repeat order. */
function repeatedNames(gates: readonly Gate[]): string[] {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const { name } of gates) {
    if (seen.has(name)) {
      repeated.add(name)
    } else {
      seen.add(name)
    }
  }
  return [...repeated]
}

/** Merge approved packet and configured task checks without replacing conflicting commands. */
function taskChecks(task: Task, config: FactoryConfig): Gate[] {
  return withSetup(
    mergeChecks(
      config.gates.filter((gate) => gate.scope === "task"),
      task.checks ?? [],
      FACTORY_CONFIGURATION,
    ),
    task.setupChecks,
  )
}

/**
 * At integration run configured gates and all approved plan and task proofs
 * against the combined tree. Packet proofs keep only author-declared `inputs`:
 * a task's `touches` are mutation hints, not a dependency closure, so a proof
 * without a declared closure is never cached and reruns every round.
 */
function integrationChecks(plan: Plan, config: FactoryConfig): Gate[] {
  // Task-local names may repeat with different commands; keep each command rather than aliasing it.
  const packetChecks = plan.tasks
    .filter((task) => !task.gated)
    .flatMap((task) =>
      withSetup(task.checks ?? [], task.setupChecks).map((gate) => ({
        ...gate,
        name: `${task.id}/${gate.name}`,
      })),
    )
  return withSetup(
    mergeChecks(
      mergeChecks(config.gates, plan.checks ?? [], FACTORY_CONFIGURATION),
      packetChecks,
      "factory configuration or plan checks",
    ),
    plan.setupChecks,
  )
}

function withSetup(gates: Gate[], setup?: Gate[]): Gate[] {
  if (setup?.length) {
    return gates.map((gate) => ({
      ...gate,
      setup: mergeChecks(setup, gate.setup ?? [], "shared setup checks"),
    }))
  }
  return gates
}

/** Integration proofs plus preflight checks: the task-independent part of an architect's authority. */
function architectBaseChecks(plan: Plan, config: FactoryConfig): Gate[] {
  return mergeChecks(
    integrationChecks(plan, config),
    plan.preflightChecks ?? [],
    "integration checks",
  )
}

function withTaskChecks(base: Gate[], task: Task, config: FactoryConfig): Gate[] {
  return mergeChecks(base, taskChecks(task, config), "integration or preflight checks")
}

/**
 * The plan-wide gates that also judge each task: every configured gate and
 * approved plan check (with plan setup) that the task's own checks do not
 * already name. A task is accepted against them as well, so an implementer
 * sees integration's verdict before its work leaves the task.
 */
function planWideTaskChecks(plan: Plan, task: Task, config: FactoryConfig): Gate[] {
  const own = new Set(taskChecks(task, config).map((gate) => gate.name))
  const planWide = withSetup(
    mergeChecks(config.gates, plan.checks ?? [], FACTORY_CONFIGURATION),
    plan.setupChecks,
  )
  // Merging validates that no plan-wide gate conflicts with a same-named task check.
  return withTaskChecks(planWide, task, config).filter((gate) => !own.has(gate.name))
}

/** Every gate a task is accepted against: its own checks first, then the plan-wide gates. */
function acceptanceChecks(plan: Plan, task: Task, config: FactoryConfig): Gate[] {
  return [...taskChecks(task, config), ...planWideTaskChecks(plan, task, config)]
}

/**
 * Takeover architects retain the current packet's advertised names as well as broader proofs;
 * those broader proofs judge integration, not this task, so only a request by name runs them.
 */
function architectTaskChecks(plan: Plan, task: Task, config: FactoryConfig): Gate[] {
  const accepted = new Set(acceptanceChecks(plan, task, config).map((gate) => gate.name))
  return withTaskChecks(architectBaseChecks(plan, config), task, config).map((gate) => {
    if (accepted.has(gate.name)) {
      return gate
    }
    return { ...gate, requestOnly: true }
  })
}

/**
 * The part of a check two same-named declarations must share: everything except
 * setup, with an unscoped legacy gate read as the integration gate it runs as.
 */
function comparableCheck(gate: Gate): Gate {
  return { ...gate, setup: undefined, scope: gate.scope ?? "integration" }
}

/**
 * Add approved checks to a base set; a same-named check must be identical apart
 * from setup (an unscoped gate equals its integration-scoped twin), so no
 * declaration silently replaces another command; the approved declaration wins.
 * @param baseSource Names where the base set came from, for the conflict message.
 * @throws {Error} When an approved check conflicts with a base check of the same name.
 */
function mergeChecks(base: Gate[], approved: Gate[], baseSource: string): Gate[] {
  const gates = new Map(base.map((gate) => [gate.name, gate]))
  for (const gate of approved) {
    const existing = gates.get(gate.name)
    if (existing && !isDeepStrictEqual(comparableCheck(existing), comparableCheck(gate))) {
      throw new Error(`check '${gate.name}' conflicts with ${baseSource}`)
    }
    gates.set(gate.name, gate)
  }
  return [...gates.values()]
}

/** Runnable work not yet accepted: the scope of every execution-readiness witness. */
function pendingTasks(plan: Pick<Plan, "tasks">): Task[] {
  return plan.tasks.filter((task) => !task.gated && task.status !== "done")
}

/** Reject missing executable authority before spending workers or mutating repository state. */
function verificationIssue(plan: Plan, config: FactoryConfig): string | undefined {
  try {
    // Built once, after the first missing-proof check, so that refusal keeps precedence over conflicts.
    let base: Gate[] | undefined
    for (const task of pendingTasks(plan)) {
      if (!taskChecks(task, config).some((gate) => !NO_OP_COMMAND.test(gate.command.trim()))) {
        return `task '${task.id}' has no approved lightweight proof; add checks to its packet or configure a task-scoped gate before implementation`
      }
      base ??= architectBaseChecks(plan, config)
      withTaskChecks(base, task, config)
    }
    if (!base) {
      integrationChecks(plan, config)
    }
  } catch (error) {
    return errorMessage(error)
  }
  return undefined
}

export {
  acceptanceChecks,
  architectTaskChecks,
  integrationChecks,
  parsePlanChecks,
  pendingTasks,
  planWideTaskChecks,
  taskChecks,
  verificationIssue,
}
