import { GATE_KEYS } from "./configGates.ts"
import { isPlainRecord } from "./record.ts"
import type { ExecutionCheck } from "./types.ts"

const INTEGRATION_EXECUTION = "$integration"

/** Plan-record subdirectory holding approved execution fixture sources. */
const EXECUTION_DIRECTORY = "execution"

/** Fixture sources are approved plan artifacts under this plan-record subdirectory. */
const EXECUTION_FIXTURE_DIRECTORY = `${EXECUTION_DIRECTORY}/`

/**
 * Private harness scratch prefix: the only factory-state location a fixture may
 * target, and one exempt from task/prerequisite ownership.
 */
const EXECUTION_SCRATCH_DIRECTORY = ".makina/lifecycle/"

const CHECK_FIELDS = new Set<string>([
  ...GATE_KEYS,
  "role",
  "tasks",
  "actions",
  "fixtures",
  "operations",
  "constraints",
])
const CONSTRAINT_FIELDS = new Set(["task", "name", "sources", "checks"])
const FIXTURE_FIELDS = new Set(["source", "target"])
const PROOF_FIELDS = new Set<string>(GATE_KEYS)
const LOCATED = /^execution_checks/u
/** Undeclared authored keys survive object spreads but never serialization. */
const UNDECLARED_FIELDS = Symbol("undeclared execution fields")

type ParsedExecutionCheck = ExecutionCheck & { [UNDECLARED_FIELDS]?: string[] }

/**
 * A nonempty, checkout-relative, slash-separated path with no leading slash,
 * backslash, NUL, or empty, `.`, `..` or `.git` component.
 */
function executionPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "" &&
    !value.startsWith("/") &&
    !value.includes("\\") &&
    !value.includes("\0") &&
    value
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== ".." && part !== ".git")
  )
}

/** Name the execution entry in a parse failure without changing the error's class. */
function located<T>(where: string, parse: () => T): T {
  try {
    return parse()
  } catch (error) {
    if (error instanceof Error && !LOCATED.test(error.message)) {
      error.message = `${where}: ${error.message}`
    }
    throw error
  }
}

function undeclaredFields(value: unknown, allowed: ReadonlySet<string>, where: string): string[] {
  if (!isPlainRecord(value)) {
    return []
  }
  return Object.keys(value)
    .filter((key) => !allowed.has(key))
    .map((key) => `${where}.${key}`)
}

function listEntries(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value
  }
  return []
}

/** Collect every unsupported authored key; reported at readiness so older plans stay loadable. */
function checkUndeclaredFields(raw: Record<string, unknown>, where: string): string[] {
  return [
    ...undeclaredFields(raw, CHECK_FIELDS, where),
    ...listEntries(raw.actions).flatMap((action, index) =>
      undeclaredFields(action, PROOF_FIELDS, `${where}.actions[${index}]`),
    ),
    ...listEntries(raw.fixtures).flatMap((fixture, index) =>
      undeclaredFields(fixture, FIXTURE_FIELDS, `${where}.fixtures[${index}]`),
    ),
    ...listEntries(raw.constraints).flatMap((constraint, index) => {
      const at = `${where}.constraints[${index}]`
      let checks: unknown
      if (isPlainRecord(constraint)) {
        ;({ checks } = constraint)
      }
      return [
        ...undeclaredFields(constraint, CONSTRAINT_FIELDS, at),
        ...listEntries(checks).flatMap((proof, proofIndex) =>
          undeclaredFields(proof, PROOF_FIELDS, `${at}.checks[${proofIndex}]`),
        ),
      ]
    }),
  ]
}

export {
  checkUndeclaredFields,
  EXECUTION_DIRECTORY,
  EXECUTION_FIXTURE_DIRECTORY,
  EXECUTION_SCRATCH_DIRECTORY,
  executionPath,
  INTEGRATION_EXECUTION,
  located,
  type ParsedExecutionCheck,
  UNDECLARED_FIELDS,
}
