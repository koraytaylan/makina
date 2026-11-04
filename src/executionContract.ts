import { isDeepStrictEqual } from "node:util"
import { GATE_KEYS } from "./configGates.ts"
import { parsePlanChecks, pendingTasks } from "./planChecks.ts"
import { PLAN_RECORDS_ROOT, planRecordDir, planRecordRelPath } from "./planPaths.ts"
import { isPlainRecord } from "./record.ts"
import { dependencyAncestors } from "./taskGraph.ts"
import { touchCovers } from "./touchClaims.ts"
import {
  type ExecutionCheck,
  type ExecutionConstraint,
  type Gate,
  isImplementationRole,
  type Plan,
  type Task,
} from "./types.ts"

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
 * Constraints a check must prove now: only `$integration` constraints on the
 * integration witness, otherwise only constraints of pending tasks the check
 * itself represents.
 */
function applicableConstraints(
  check: ExecutionCheck,
  pendingIds: ReadonlySet<string>,
): ExecutionConstraint[] {
  const constraints = check.constraints ?? []
  if (check.tasks.includes(INTEGRATION_EXECUTION)) {
    return constraints.filter((constraint) => constraint.task === INTEGRATION_EXECUTION)
  }
  return constraints.filter(
    (constraint) => check.tasks.includes(constraint.task) && pendingIds.has(constraint.task),
  )
}

/** Authoring location of a plan record before it is resolved against a checkout. */
function defaultPlanRecordPrefix(plan: Pick<Plan, "slug">): string {
  return `${planRecordDir(plan.slug)}/`
}

/**
 * Checkout-relative, slash-terminated plan-record prefix: the
 * {@link planRecordRelPath} directory with a trailing `/`, so plans resolved
 * outside `docs/plans` are judged where they actually live.
 * @throws {Error} When the plan directory is not strictly inside the checkout.
 */
async function planRecordPrefix(root: string, plan: Pick<Plan, "dir">): Promise<string> {
  return `${await planRecordRelPath(root, plan)}/`
}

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

/**
 * Validate the entire pending-task execution route, not merely a baseline
 * compatibility table. `recordPrefix` is the checkout-relative plan-record
 * prefix from {@link planRecordPrefix}; it defaults to the authoring location.
 */
function executionIssue(
  plan: Plan,
  recordPrefix = defaultPlanRecordPrefix(plan),
): string | undefined {
  const pending = pendingTasks(plan)
  if (!plan.executionChecks?.length) {
    return `plan ${plan.slug} must declare execution_checks covering every pending task's role, preparation and proof route`
  }
  for (const check of plan.executionChecks) {
    const issue = executionCheckIssue(plan, check, recordPrefix)
    if (issue) {
      return issue
    }
  }
  for (const task of pending) {
    if (plan.executionChecks.filter((check) => check.tasks.includes(task.id)).length !== 1) {
      return `execution_checks must cover pending task '${task.id}' exactly once`
    }
  }
  if (
    plan.executionChecks.filter((check) => check.tasks.includes(INTEGRATION_EXECUTION)).length !== 1
  ) {
    return "execution_checks must cover $integration exactly once"
  }
  return undefined
}

function executionCheckIssue(
  plan: Plan,
  check: ExecutionCheck,
  recordPrefix: string,
): string | undefined {
  const undeclared = (check as ParsedExecutionCheck)[UNDECLARED_FIELDS]
  if (undeclared?.length) {
    return `execution check '${check.name}' declares unsupported field(s) ${undeclared.join(", ")}; a misspelled key would silently drop its obligation`
  }
  if (check.tasks.includes(INTEGRATION_EXECUTION)) {
    return integrationIssue(plan, check, recordPrefix)
  }
  const represented = check.tasks.map((id) =>
    plan.tasks.find((task) => task.id === id && !task.gated),
  )
  if (represented.some((task) => !task)) {
    return `execution check '${check.name}' names an unknown or gated task`
  }
  const tasks = represented.filter(
    (task): task is Task => task !== undefined && task.status !== "done",
  )
  const [first] = tasks
  if (!first) {
    return undefined
  }
  if (tasks.some((task) => (task.role ?? "developer") !== check.role)) {
    return `execution check '${check.name}' does not match its tasks' implementation role`
  }
  if (tasks.some((task) => !isDeepStrictEqual(task.setupChecks ?? [], first.setupChecks ?? []))) {
    return `execution check '${check.name}' groups tasks with different preparation routes`
  }
  const authorityIssue = operationIssue(check)
  if (authorityIssue) {
    return authorityIssue
  }
  const constraintError = constraintIssue(
    check,
    tasks.map((task) => task.id),
  )
  if (constraintError) {
    return constraintError
  }
  if (
    !check.constraints &&
    tasks.some((task) => !task.checks?.some((gate) => gate.command === check.command))
  ) {
    return `execution check '${check.name}' must execute an actual approved packet check for each represented task, not a generic environment probe; without a matching packet/integration command it must supply source-specific constraints`
  }
  const byId = new Map(plan.tasks.map((task) => [task.id, task]))
  return fixtureOwnershipIssue(
    check,
    tasks.map((task) => prerequisitePaths(plan, byId, task)),
    recordPrefix,
  )
}

function integrationIssue(
  plan: Plan,
  check: ExecutionCheck,
  recordPrefix: string,
): string | undefined {
  if (check.tasks.length !== 1 || check.role !== "architect" || check.actions?.length) {
    return "integration execution witness must name only $integration, use the architect role and rely on approved setup rather than shell actions"
  }
  if (check.operations?.some((operation) => operation !== "edit")) {
    return `execution check '${check.name}' cannot claim copy/shell operations: the integration witness has no shell actions to demonstrate them`
  }
  const constraintError = constraintIssue(check, [INTEGRATION_EXECUTION])
  if (constraintError) {
    return constraintError
  }
  if (!(check.constraints || plan.checks?.some((gate) => gate.command === check.command))) {
    return `execution check '${check.name}' must execute an actual approved integration check, not a generic environment probe; without a matching packet/integration command it must supply source-specific constraints`
  }
  const runnable = plan.tasks.filter((task) => !task.gated).flatMap((task) => task.touches)
  return fixtureOwnershipIssue(check, [runnable], recordPrefix)
}

function constraintIssue(check: ExecutionCheck, pending: string[]): string | undefined {
  const { constraints } = check
  if (!constraints) {
    return undefined // Legacy exact-gate witnesses remain explicit opt-in proofs.
  }
  if (constraints.some((constraint) => !check.tasks.includes(constraint.task))) {
    return `execution check '${check.name}' has a constraint for an unrepresented task`
  }
  if (
    new Set(constraints.map((constraint) => `${constraint.task}/${constraint.name}`)).size !==
    constraints.length
  ) {
    return `execution check '${check.name}' has duplicate constraint identities`
  }
  if (pending.some((id) => !constraints.some((constraint) => constraint.task === id))) {
    return `execution check '${check.name}' must supply source-specific constraints for every pending task`
  }
  return undefined
}

function operationIssue(check: ExecutionCheck): string | undefined {
  if (!check.operations?.length) {
    return `execution check '${check.name}' must declare the authoring operations required by its packets; host fixture seeding does not prove worker authority`
  }
  if (check.role === "developer" && check.operations.some((operation) => operation !== "edit")) {
    return `execution check '${check.name}' requires copy/shell authority: assign its tasks to an architect instead of relying on host-seeded fixtures`
  }
  if (check.actions?.length && !check.operations.includes("shell")) {
    return `execution check '${check.name}' must declare shell operations for its architect actions`
  }
  if (check.operations.some((operation) => operation !== "edit") && !check.actions?.length) {
    return `execution check '${check.name}' must demonstrate its copy/shell operations with approved architect actions, not host fixture seeding`
  }
  return undefined
}

/**
 * Fixtures copy approved `execution/` plan artifacts onto targets owned by
 * every represented closure (or lifecycle scratch), never onto plan records
 * or onto a source cited by one of the check's constraints.
 */
function fixtureOwnershipIssue(
  check: ExecutionCheck,
  closures: string[][],
  recordPrefix: string,
): string | undefined {
  const sources = `${recordPrefix}${EXECUTION_FIXTURE_DIRECTORY}`
  const constraintSources = new Set(
    (check.constraints ?? []).flatMap((constraint) => constraint.sources),
  )
  for (const fixture of check.fixtures ?? []) {
    // A seeded prototype must never replace the baseline bytes a constraint cites.
    if (constraintSources.has(fixture.target)) {
      return `execution check '${check.name}' fixture target '${fixture.target}' is a constraint source; constraints must prove the baseline file, not a seeded copy`
    }
    if (
      !fixture.source.startsWith(sources) ||
      fixture.target.startsWith(`${PLAN_RECORDS_ROOT}/`) ||
      fixture.target.startsWith(recordPrefix) ||
      !(
        fixture.target.startsWith(EXECUTION_SCRATCH_DIRECTORY) ||
        closures.every((paths) => paths.some((path) => touchCovers(path, fixture.target)))
      )
    ) {
      return `execution check '${check.name}' fixture must use approved ${sources} sources and task/prerequisite-owned targets`
    }
  }
  return undefined
}

/**
 * Touch claims of `root` and its transitive prerequisites ({@link dependencyAncestors}),
 * so a dependency cycle terminates and an unknown dependency id (in a structurally
 * unvalidated plan) contributes nothing instead of crashing.
 */
function prerequisitePaths(plan: Plan, byId: Map<string, Task>, root: Task): string[] {
  const allowed = dependencyAncestors(root, byId)
  allowed.add(root.id)
  return plan.tasks.filter((task) => allowed.has(task.id)).flatMap((task) => task.touches)
}

export {
  applicableConstraints,
  EXECUTION_DIRECTORY,
  EXECUTION_FIXTURE_DIRECTORY,
  EXECUTION_SCRATCH_DIRECTORY,
  executionIssue,
  executionPath,
  INTEGRATION_EXECUTION,
  parseExecutionChecks,
  planRecordPrefix,
}
