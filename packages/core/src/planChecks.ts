import { isDeepStrictEqual } from "node:util"
import { parseGate } from "./configGates.ts"
import { errorMessage } from "./errorMessage.ts"
import { gateExecutionIdentity } from "./gateFingerprint.ts"
import { doneWhenProofIssues } from "./planDoneWhenProof.ts"
import type { FactoryConfig, Gate, Plan, Task } from "./types.ts"

const NO_OP_COMMAND = /^(?:true|:|exit[ \t]+0)(?:(?:[ \t]*;[ \t]*|[ \t]+)(?:#[^\n]*)?)?$/u
const FACTORY_CONFIGURATION = "factory configuration"
/** The one authored proof list whose gates judge work, and so may carry a `fix`. */
const FIXABLE_FIELD = "checks"

/** Comment-only commands and the recognized shell no-ops, even when annotated with comments. */
function isNoOpGate(command: string): boolean {
  return command
    .split("\n")
    .map((line) => line.trim())
    .every((line) => !line || line.startsWith("#") || NO_OP_COMMAND.test(line))
}

/**
 * Parse approval-bound commands; packet location, never a worker, assigns their scope.
 * @param field The authored key being parsed, so every error names the key the author wrote.
 */
function parsePlanChecks(
  value: unknown,
  scope: "task" | "integration",
  field = FIXABLE_FIELD,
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
    if (gate.fix !== undefined && field !== FIXABLE_FIELD) {
      throw new Error(
        `${field}[${index}] (${gate.name}) cannot declare fix; only ${FIXABLE_FIELD} judge work a fix can correct`,
      )
    }
    if (isNoOpGate(gate.command)) {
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

/** Keep every approved task name for role requests, including aliases of the same proof. */
function taskChecks(task: Task, config: FactoryConfig): Gate[] {
  return withSetup(
    mergeChecks(configuredTaskGates(config), task.checks ?? [], FACTORY_CONFIGURATION),
    task.setupChecks,
  )
}

/**
 * Every configured gate and every approved plan and task proof, named for the
 * combined tree: the catalog an integration-scoped architect may run by name.
 * Packet proofs keep only author-declared `inputs`: a task's `touches` are
 * mutation hints, not a dependency closure, so a proof without a declared
 * closure is never cached and reruns every round.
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
  // The plan tier and the configured task gates are merged before the packet
  // proofs, so a same-named declaration that contradicts the other is refused
  // before any gate runs.
  return withSetup(
    mergeChecks(
      mergeChecks(
        configuredTaskGates(config),
        planScopedChecks(plan, config),
        FACTORY_CONFIGURATION,
      ),
      packetChecks,
      "factory configuration or plan checks",
    ),
    plan.setupChecks,
  )
}

/**
 * The final plan gates as they run: the plan tier alone, with the plan's setup
 * checks, and every command run once. A task's own checks and the configured
 * task-scoped gates already passed in that task's sweep before it landed, so
 * they never run again here. On one tree one command with the same inputs,
 * setup, fix and deadline proves one thing, so the first declaration runs, in
 * its place, and stands for the rest. Each repeat it dropped is named with the
 * gate that stands for it.
 */
function finalSweepChecks(plan: Plan, config: FactoryConfig) {
  return sweepChecks(withSetup(planTierDeclarations(plan, config), plan.setupChecks))
}

/** Only configured invariants may spend corrections while later tasks are still pending. */
function landingChecks(plan: Plan, config: FactoryConfig) {
  const gates = config.gates.filter((gate) => gate.afterLanding)
  return sweepChecks(withSetup(gates, plan.setupChecks))
}

/** Group only after resolving scope, setup and name conflicts. The first name owns the proof. */
function sweepChecks(declarations: readonly Gate[]) {
  const first = new Map<string, string>()
  const gates: Gate[] = []
  const repeats: { name: string; standsIn: string }[] = []
  for (const gate of declarations) {
    const key = sweepKey(gate)
    const standsIn = first.get(key)
    if (standsIn === undefined) {
      first.set(key, gate.name)
      gates.push(gate)
    } else {
      repeats.push({ name: gate.name, standsIn })
    }
  }
  return { gates, repeats }
}

/**
 * The gates that judge the combined plan tree: every configured gate that is
 * not task-scoped, plus the plan's own approved checks. These are the
 * repo-wide gates; they judge the plan branch as a whole, never one task's
 * worktree, so they are charged to the plan tier and run where the plan
 * branch lives. The plan's own setup checks are applied where the tier runs.
 */
function planScopedChecks(plan: Plan, config: FactoryConfig): Gate[] {
  return sweepChecks(planTierDeclarations(plan, config)).gates
}

/** The plan tier as declared: the configured gates that are not task-scoped, then the plan's own checks. */
function planTierDeclarations(plan: Plan, config: FactoryConfig): Gate[] {
  return mergeChecks(
    config.gates.filter((gate) => gate.scope !== "task"),
    plan.checks ?? [],
    FACTORY_CONFIGURATION,
  )
}

/**
 * The configured gates that judge one task's own work: a gate declared with
 * task scope. They are charged to every task, so each task's sweep runs them
 * beside the task's own proof.
 */
function configuredTaskGates(config: FactoryConfig): Gate[] {
  return config.gates.filter((gate) => gate.scope === "task")
}

function sweepKey(gate: Gate): string {
  // A sweep reports the aliases it groups; each retained proof still names its own gate.
  return JSON.stringify({ ...gateExecutionIdentity(gate), name: undefined })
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

/** A shared baseline uses its approved setup. Integration-only setup may need files tasks create. */
function preflightChecks(plan: Plan): Gate[] {
  const checks = plan.preflightChecks ?? []
  if (!plan.setupChecks?.length) {
    return checks
  }
  const shared = new Map(plan.checks?.map((gate) => [gate.name, comparableCheck(gate)]))
  return checks.flatMap((gate) => {
    if (isDeepStrictEqual(shared.get(gate.name), comparableCheck(gate))) {
      return withSetup([gate], plan.setupChecks)
    }
    return [gate]
  })
}

/** Integration proofs plus preflight checks: the task-independent part of an architect's authority. */
function architectBaseChecks(plan: Plan, config: FactoryConfig): Gate[] {
  return mergeChecks(integrationChecks(plan, config), preflightChecks(plan), "integration checks")
}

function withTaskChecks(base: Gate[], task: Task, config: FactoryConfig): Gate[] {
  return mergeChecks(base, taskChecks(task, config), "integration or preflight checks")
}

/** Count and replay the same distinct proofs that judge a task at acceptance. */
function acceptanceChecks(task: Task, config: FactoryConfig): Gate[] {
  return sweepChecks(taskChecks(task, config)).gates
}

/**
 * Takeover architects retain the current packet's advertised names as well as broader proofs;
 * those broader proofs judge the plan, not this task, so only a request by name runs them.
 */
function architectTaskChecks(plan: Plan, task: Task, config: FactoryConfig): Gate[] {
  const accepted = new Set(taskChecks(task, config).map((gate) => gate.name))
  return withTaskChecks(architectBaseChecks(plan, config), task, config).map((gate) => {
    if (accepted.has(gate.name)) {
      return gate
    }
    return { ...gate, requestOnly: true }
  })
}

/**
 * The part of a check two same-named declarations must share: everything except
 * setup and intermediate timing, with an unscoped legacy gate read as the integration gate it runs as.
 */
function comparableCheck(gate: Gate): Gate {
  return { ...gate, setup: undefined, afterLanding: undefined, scope: gate.scope ?? "integration" }
}

/**
 * Add approved checks to a base set; a same-named check must be identical apart
 * from setup and intermediate timing (an unscoped gate equals its integration-scoped twin), so no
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
      if (!taskChecks(task, config).some((gate) => !isNoOpGate(gate.command))) {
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
  const unproved = doneWhenProofIssues(pendingTasks(plan), plan, config.gates)
  if (unproved.length > 0) {
    return unproved.join("; ")
  }
  return undefined
}

export {
  acceptanceChecks,
  architectTaskChecks,
  finalSweepChecks,
  integrationChecks,
  isNoOpGate,
  landingChecks,
  parsePlanChecks,
  pendingTasks,
  planScopedChecks,
  preflightChecks,
  sweepChecks,
  sweepKey,
  taskChecks,
  verificationIssue,
}
