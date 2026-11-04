import {
  checkUndeclaredFields,
  EXECUTION_SCRATCH_DIRECTORY,
  executionPath,
  located,
  type ParsedExecutionCheck,
  UNDECLARED_FIELDS,
} from "./executionFields.ts"
import { parsePlanChecks } from "./planChecks.ts"
import { isPlainRecord } from "./record.ts"
import {
  type ExecutionCheck,
  type ExecutionConstraint,
  type Gate,
  isImplementationRole,
} from "./types.ts"

/** Parse approved execution witnesses without allowing developer witnesses to acquire raw shell steps. */
function parseExecutionChecks(value: unknown): ExecutionCheck[] | undefined {
  if (value === undefined) {
    return undefined
  }
  const gates = parsePlanChecks(value, "integration", "execution_checks")
  if (gates === undefined) {
    return undefined
  }
  const raws = value as Record<string, unknown>[]
  return gates.map((gate, index) => {
    const where = `execution_checks[${index}]`
    const raw = raws[index]
    if (raw === undefined) {
      throw new Error(`${where} has no record`)
    }
    return located(where, () => parseExecutionCheck(gate, raw, where))
  })
}

function parseExecutionCheck(
  gate: Gate,
  raw: Record<string, unknown>,
  where: string,
): ExecutionCheck {
  if (!isImplementationRole(raw.role)) {
    throw new Error("execution check role must be developer or architect")
  }
  const tasks = executionTasks(raw.tasks)
  const actions = parsePlanChecks(raw.actions, "task", `${where}.actions`)
  if (actions && raw.role !== "architect") {
    throw new Error("execution shell actions require an architect-owned task")
  }
  if (gate.inputs || actions?.some((action) => action.inputs)) {
    throw new Error("execution witnesses and actions must run uncached")
  }
  const fixtures = parseFixtures(raw.fixtures, where)
  const operations = parseOperations(raw.operations)
  const constraints = parseConstraints(raw.constraints, where)
  const undeclared = checkUndeclaredFields(raw, where)
  let choice: Partial<{ actions: Gate[] }>
  if (actions) {
    choice = { actions }
  } else {
    choice = {}
  }
  let choice2: Partial<{ fixtures: { source: string; target: string }[] }>
  if (fixtures) {
    choice2 = { fixtures }
  } else {
    choice2 = {}
  }
  let choice3: Partial<{ operations: ("edit" | "copy" | "shell")[] }>
  if (operations) {
    choice3 = { operations }
  } else {
    choice3 = {}
  }
  const check: ParsedExecutionCheck = {
    ...gate,
    tasks,
    role: raw.role,
    ...choice,
    ...choice2,
    ...choice3,
    constraints,
  }
  if (undeclared.length > 0) {
    check[UNDECLARED_FIELDS] = undeclared
  }
  return check
}

function parseConstraints(value: unknown, where: string): ExecutionConstraint[] | undefined {
  if (value === undefined) {
    return undefined
  }
  if (!(Array.isArray(value) && value.length > 0)) {
    throw new Error("execution constraints must be a nonempty list")
  }
  return value.map((entry: unknown, index) => {
    const at = `${where}.constraints[${index}]`
    return located(at, () => parseConstraint(entry, at))
  })
}

/** Parse one constraint entry; `at` locates its nested proof errors. */
function parseConstraint(entry: unknown, at: string): ExecutionConstraint {
  if (!isPlainRecord(entry)) {
    throw new Error("execution constraint must be an object")
  }
  const raw = entry
  const checks = parsePlanChecks(raw.checks, "task", `${at}.checks`)
  if (
    typeof raw.task !== "string" ||
    !raw.task ||
    typeof raw.name !== "string" ||
    !raw.name.trim() ||
    !checks
  ) {
    throw new Error("execution constraint requires task, name and executable checks")
  }
  if (!(Array.isArray(raw.sources) && raw.sources.length > 0 && raw.sources.every(executionPath))) {
    throw new Error("execution constraint requires safe, nonempty source paths")
  }
  if (checks.some((gate) => gate.inputs)) {
    throw new Error("execution constraint proofs must run uncached")
  }
  return { task: raw.task, name: raw.name, sources: raw.sources as string[], checks }
}

/** True when `value` is a nonempty list of distinct items that all pass `valid`. */
function isUniqueList<T>(value: unknown, valid: (item: unknown) => item is T): value is T[] {
  const distinct = (items: unknown[]) => new Set(items).size === items.length
  return Array.isArray(value) && value.length > 0 && value.every(valid) && distinct(value)
}

function parseOperations(value: unknown): ExecutionCheck["operations"] {
  const isOperation = (op: unknown) => op === "edit" || op === "copy" || op === "shell"
  if (value === undefined || isUniqueList(value, isOperation)) {
    return value
  }
  throw new Error("execution operations must be a nonempty unique list of edit, copy or shell")
}

function executionTasks(value: unknown): string[] {
  if (isUniqueList(value, (id): id is string => typeof id === "string" && id !== "")) {
    return value
  }
  throw new Error("execution check tasks must be a nonempty list of unique task ids")
}

/** Parse a check's fixtures; each entry's error names `where.fixtures[index]`. */
function parseFixtures(value: unknown, where: string): ExecutionCheck["fixtures"] {
  if (value === undefined) {
    return undefined
  }
  if (!Array.isArray(value)) {
    throw new Error("execution fixtures must be a list of source/target paths")
  }
  const fixtures = value.map((entry: unknown, index) =>
    located(`${where}.fixtures[${index}]`, () => parseFixture(entry)),
  )
  if (new Set(fixtures.map((fixture) => fixture.target)).size !== fixtures.length) {
    throw new Error("execution fixtures have duplicate targets")
  }
  return fixtures
}

/**
 * Parse one fixture; beyond {@link executionPath}, the target must also stay
 * outside `.makina/` except under {@link EXECUTION_SCRATCH_DIRECTORY}.
 */
function parseFixture(value: unknown): { source: string; target: string } {
  if (!isPlainRecord(value)) {
    throw new Error("execution fixture must be a source/target object")
  }
  const { source, target } = value as { source?: unknown; target?: unknown }
  if (
    !(executionPath(source) && executionPath(target)) ||
    (target.startsWith(".makina/") && !target.startsWith(EXECUTION_SCRATCH_DIRECTORY))
  ) {
    throw new Error(
      "execution fixtures require safe source/target paths outside Git and factory state",
    )
  }
  return { source, target }
}

export { parseExecutionChecks }
