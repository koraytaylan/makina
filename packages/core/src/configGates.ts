import { refuseUnknownKeys } from "./configTable.ts"
import { isPlainRecord } from "./record.ts"
import { GATE_TIMEOUT_RULE, isGateTimeout } from "./runShell.ts"
import type { FactoryConfig } from "./types.ts"

const GATE_KEYS = ["name", "command", "scope", "inputs", "timeout_ms", "fix"] as const
const CONFIGURED_GATE_KEYS = [...GATE_KEYS, "after_landing"]
const FACTORY_GATE_LOCATION = "factory.toml: gates"

/** Validate a shell gate before binding it to host-owned execution. */
function parseGate(
  gate: unknown,
  index: number,
  where = FACTORY_GATE_LOCATION,
): FactoryConfig["gates"][number] {
  if (!isPlainRecord(gate)) {
    throw new Error(`${where}[${index}] must be a table`)
  }
  if (where === FACTORY_GATE_LOCATION) {
    refuseUnknownKeys(gate, `gates[${index}]`, CONFIGURED_GATE_KEYS, "[[gates]]")
  }
  const { name, command, timeout_ms: timeoutMs, scope, inputs, fix } = gate
  if (typeof name !== "string" || name.trim() === "") {
    throw new Error(`${where}[${index}] needs a non-empty name`)
  }
  if (typeof command !== "string" || command.trim() === "") {
    throw new Error(`${where}[${index}] needs a non-empty command`)
  }
  // A shell command cannot carry a NUL byte: the spawn would settle it as exit 127
  // at gate time, so the malformed gate is refused when the config loads instead.
  if (command.includes("\0")) {
    throw new Error(`${where}[${index}] (${name}) command must not contain a NUL byte`)
  }
  if (timeoutMs !== undefined && !isGateTimeout(timeoutMs)) {
    throw new Error(`${where}[${index}].timeout_ms ${GATE_TIMEOUT_RULE}`)
  }
  validateGateScope(scope, index, where)
  validateGateFix(fix, `${where}[${index}] (${name})`)
  if (inputs !== undefined && !validGateInputs(inputs)) {
    throw new Error(
      `${where}[${index}].inputs must be non-empty repo-relative globs without parent traversal or the root '.'; omit inputs to check the whole checkout`,
    )
  }
  return {
    ...landingTiming(gate, index, where),
    name,
    command,
    ...(timeoutMs !== undefined && { timeoutMs }),
    ...(scope !== undefined && { scope }),
    ...(inputs !== undefined && { inputs: inputs as string[] }),
    ...(fix !== undefined && { fix }),
  }
}

function landingTiming(gate: Record<string, unknown>, index: number, where: string) {
  const timing = gate.after_landing
  if (timing === undefined) {
    return {}
  }
  if (where !== FACTORY_GATE_LOCATION || gate.scope === "task" || typeof timing !== "boolean") {
    throw new Error(`${where}[${index}].after_landing must be a boolean on a plan gate`)
  }
  if (timing) {
    return { afterLanding: true as const }
  }
  return {}
}

/** A gate's fix is a shell command like the gate's own: non-empty, with no NUL byte. */
function validateGateFix(fix: unknown, gate: string): asserts fix is string | undefined {
  if (fix === undefined) {
    return
  }
  if (typeof fix !== "string" || fix.trim() === "" || fix.includes("\0")) {
    throw new Error(`${gate} fix must be a non-empty command without a NUL byte`)
  }
}

function validateGateScope(
  scope: unknown,
  index: number,
  where: string,
): asserts scope is "task" | "integration" | undefined {
  if (scope !== undefined && scope !== "task" && scope !== "integration") {
    throw new Error(`${where}[${index}].scope must be task or integration`)
  }
}

const PARENT_INPUT_PATTERN = /(?:^|[/{,])\.\.(?:[/},]|$)/u
// Bun.Glob(".") yields no entries, so a root declaration would reuse a proof across edits.
const ROOT_INPUT_PATTERN = /^\.(?:\/+\.)*\/*$/u

function validGateInputs(inputs: unknown): inputs is string[] {
  return (
    Array.isArray(inputs) &&
    inputs.length > 0 &&
    inputs.every(
      (input) =>
        typeof input === "string" &&
        input.trim() !== "" &&
        !input.startsWith("/") &&
        !ROOT_INPUT_PATTERN.test(input) &&
        !PARENT_INPUT_PATTERN.test(input) &&
        !input.includes("\\") &&
        !input.startsWith("!"),
    )
  )
}

function applyGates(value: unknown, config: FactoryConfig): void {
  if (value === undefined) {
    return
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("factory.toml: [[gates]] must be a non-empty array")
  }
  config.gates = value.map((gate, index) => parseGate(gate, index))
  if (new Set(config.gates.map((gate) => gate.name)).size !== config.gates.length) {
    throw new Error("factory.toml: gates must have unique names")
  }
}

export { applyGates, GATE_KEYS, parseGate }
