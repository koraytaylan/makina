import { isDeepStrictEqual } from "node:util"
import { parseGate } from "./config.ts"
import type { FactoryConfig, Gate, Plan, Task } from "./types.ts"

const NO_OP_COMMAND = /^(?:true|:|exit\s+0)\s*;?$/u

/**
 * Shared inputs that can invalidate any packet proof even when the packet's own
 * touched files are unchanged. Keeping this closure explicit lets unchanged
 * task proofs reuse their host evidence instead of rerunning all 350 checks.
 */
export const SHARED_PROOF_INPUTS = [
  "package.json",
  "bun.lock",
  "tsconfig.json",
  "biome.json",
  "scripts/**",
  "tests/support/**",
]

/** Parse approval-bound commands; packet location, never a worker, assigns their scope. */
export function parsePlanChecks(value: unknown, scope: "task" | "integration"): Gate[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("checks must be a non-empty list of named executable proofs")
  }
  const gates = value.map((raw, index) => {
    const gate = parseGate(raw, index, "checks")
    if (gate.scope !== undefined && gate.scope !== scope) {
      throw new Error(`checks in this document must have ${scope} scope`)
    }
    if (NO_OP_COMMAND.test(gate.command.trim())) {
      throw new Error("checks must prove an outcome, not run a no-op command")
    }
    return { ...gate, scope }
  })
  if (new Set(gates.map((gate) => gate.name)).size !== gates.length) {
    throw new Error("checks must have unique names within their document")
  }
  return gates
}

/** Merge approved packet and configured task checks without replacing conflicting commands. */
export function taskChecks(task: Task, config: FactoryConfig): Gate[] {
  return withSetup(
    mergeChecks(
      config.gates.filter((gate) => gate.scope === "task"),
      task.checks ?? [],
    ),
    task.setupChecks,
  )
}

/** At integration run configured gates and all approved plan and task proofs against the combined tree. */
export function integrationChecks(plan: Plan, config: FactoryConfig): Gate[] {
  // Task-local names may repeat with different commands; keep each command rather than aliasing it.
  const packetChecks = plan.tasks
    .filter((task) => !task.gated)
    .flatMap((task) =>
      withSetup(task.checks ?? [], task.setupChecks).map((gate) => ({
        ...gate,
        name: `${task.id}/${gate.name}`,
        inputs: gate.inputs ?? proofInputs(task),
      })),
    )
  return withSetup(
    mergeChecks(mergeChecks(config.gates, plan.checks ?? []), packetChecks),
    plan.setupChecks,
  )
}

/** A packet proof depends on its owned files plus the shared proof toolchain. */
function proofInputs(task: Task): string[] {
  return [...new Set([...task.touches, ...SHARED_PROOF_INPUTS])]
}

function withSetup(gates: Gate[], setup?: Gate[]): Gate[] {
  return setup?.length
    ? gates.map((gate) => ({ ...gate, setup: mergeChecks(setup, gate.setup ?? []) }))
    : gates
}

/** Takeover architects retain the current packet's advertised names as well as broader proofs. */
export function architectTaskChecks(plan: Plan, task: Task, config: FactoryConfig): Gate[] {
  return mergeChecks(
    mergeChecks(integrationChecks(plan, config), plan.preflightChecks ?? []),
    taskChecks(task, config),
  )
}

function mergeChecks(configured: Gate[], approved: Gate[]): Gate[] {
  const gates = new Map(configured.map((gate) => [gate.name, gate]))
  for (const gate of approved) {
    const existing = gates.get(gate.name)
    if (
      existing &&
      !isDeepStrictEqual({ ...existing, setup: undefined }, { ...gate, setup: undefined })
    ) {
      throw new Error(`check '${gate.name}' conflicts with factory configuration`)
    }
    gates.set(gate.name, gate)
  }
  return [...gates.values()]
}

/** Reject missing executable authority before spending workers or mutating repository state. */
export function verificationIssue(plan: Plan, config: FactoryConfig): string | undefined {
  try {
    for (const task of plan.tasks.filter(
      (candidate) => !candidate.gated && candidate.status !== "done",
    )) {
      if (!taskChecks(task, config).some((gate) => !NO_OP_COMMAND.test(gate.command.trim()))) {
        return `task '${task.id}' has no approved lightweight proof; add checks to its packet or configure a task-scoped gate before implementation`
      }
      architectTaskChecks(plan, task, config)
    }
    integrationChecks(plan, config)
  } catch (error) {
    return (error as Error).message
  }
  return undefined
}
