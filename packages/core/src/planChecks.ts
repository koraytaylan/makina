import { isDeepStrictEqual } from "node:util"
import { parseGate } from "./configGates.ts"
import { errorMessage } from "./errorMessage.ts"
import { doneWhenProofIssues } from "./planDoneWhenProof.ts"
import type { FactoryConfig, Gate, Plan, Task } from "./types.ts"

const NO_OP_COMMAND = /^(?:true|:|exit\s+0)\s*;?$/u
const FACTORY_CONFIGURATION = "factory configuration"
/** The one authored proof list whose gates judge work, and so may carry a `fix`. */
const FIXABLE_FIELD = "checks"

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
function finalSweepChecks(
  plan: Plan,
  config: FactoryConfig,
): { gates: Gate[]; repeats: { name: string; standsIn: string }[] } {
  const first = new Map<string, string>()
  const gates: Gate[] = []
  const repeats: { name: string; standsIn: string }[] = []
  for (const gate of withSetup(planTierDeclarations(plan, config), plan.setupChecks)) {
    const key = planTierKey(gate)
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
  return dedupePlanTier(planTierDeclarations(plan, config))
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

/**
 * Keep the first name for a plan-tier gate with the same command, declared
 * inputs, setup, fix and deadline. Task-scoped gates remain separate because
 * they judge one task's work beside that task's own proof.
 */
function dedupePlanTier(gates: Gate[]): Gate[] {
  const seen = new Set<string>()
  const unique: Gate[] = []
  for (const gate of gates) {
    if (gate.scope === "task") {
      unique.push(gate)
    } else {
      const key = planTierKey(gate)
      if (!seen.has(key)) {
        seen.add(key)
        unique.push(gate)
      }
    }
  }
  return unique
}

function planTierKey(gate: Gate): string {
  return JSON.stringify([
    gate.command,
    gate.inputs ?? [],
    gate.setup ?? [],
    gate.fix ?? "",
    gate.timeoutMs ?? 0,
  ])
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

/**
 * Every gate a task is accepted against: the task tier, its own approved
 * checks first and then the configured task-scoped gates. The repo-wide gates
 * belong to the plan tier: they judge the combined plan tree, so they never
 * run in a task's worktree and never charge one task the whole repository's
 * build.
 */
function acceptanceChecks(task: Task, config: FactoryConfig): Gate[] {
  return taskChecks(task, config)
}

/**
 * Takeover architects retain the current packet's advertised names as well as broader proofs;
 * those broader proofs judge the plan, not this task, so only a request by name runs them.
 */
function architectTaskChecks(plan: Plan, task: Task, config: FactoryConfig): Gate[] {
  const accepted = new Set(acceptanceChecks(task, config).map((gate) => gate.name))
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
  parsePlanChecks,
  pendingTasks,
  planScopedChecks,
  preflightChecks,
  taskChecks,
  verificationIssue,
}
