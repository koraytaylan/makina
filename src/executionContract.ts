import { isDeepStrictEqual } from "node:util"
import {
  EXECUTION_FIXTURE_DIRECTORY,
  EXECUTION_SCRATCH_DIRECTORY,
  INTEGRATION_EXECUTION,
  type ParsedExecutionCheck,
  UNDECLARED_FIELDS,
} from "./executionFields.ts"
import { pendingTasks } from "./planChecks.ts"
import { PLAN_RECORDS_ROOT, planRecordDir, planRecordRelPath } from "./planPaths.ts"
import { dependencyAncestors } from "./taskGraph.ts"
import { touchCovers } from "./touchClaims.ts"
import type { ExecutionCheck, ExecutionConstraint, Plan, Task } from "./types.ts"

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
    return `execution check '${check.name}' cannot claim copy/shell operations: the integration witness has no shell actions to demonstrate them; declare operations: [edit] or omit them, since the host runs the integration command itself`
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

export { applicableConstraints, executionIssue, planRecordPrefix }
