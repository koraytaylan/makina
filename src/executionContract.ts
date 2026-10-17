import { isDeepStrictEqual } from "node:util"
import { parsePlanChecks } from "./planChecks.ts"
import type { ExecutionCheck, ExecutionConstraint, Plan, Task } from "./types.ts"

export const INTEGRATION_EXECUTION = "$integration"

/** Require literal checkout-relative file paths; fixture seeding never writes Git or factory state. */
export function executionPath(value: unknown): value is string {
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

/** Parse approved execution witnesses without allowing developer witnesses to acquire raw shell steps. */
export function parseExecutionChecks(value: unknown): ExecutionCheck[] | undefined {
  if (value === undefined) return undefined
  const gates = parsePlanChecks(value, "integration")!
  return gates.map((gate, index) => {
    const raw = (value as Record<string, unknown>[])[index]!
    if (raw.role !== "developer" && raw.role !== "architect")
      throw new Error("execution check role must be developer or architect")
    const tasks = executionTasks(raw.tasks)
    const actions = parsePlanChecks(raw.actions, "task")
    if (actions && raw.role !== "architect")
      throw new Error("execution shell actions require an architect-owned task")
    if (gate.inputs || actions?.some((action) => action.inputs))
      throw new Error("execution witnesses and actions must run uncached")
    const fixtures = parseFixtures(raw.fixtures)
    const operations = parseOperations(raw.operations)
    const constraints = parseConstraints(raw.constraints)
    return {
      ...gate,
      tasks,
      role: raw.role,
      ...(actions ? { actions } : {}),
      ...(fixtures ? { fixtures } : {}),
      ...(operations ? { operations } : {}),
      constraints,
    }
  })
}

function parseConstraints(value: unknown): ExecutionConstraint[] | undefined {
  if (value === undefined) return undefined
  if (!(Array.isArray(value) && value.length))
    throw new Error("execution constraints must be a nonempty list")
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw new Error("execution constraint must be an object")
    const raw = entry as Record<string, unknown>
    const checks = parsePlanChecks(raw.checks, "task")
    if (
      typeof raw.task !== "string" ||
      !raw.task ||
      typeof raw.name !== "string" ||
      !raw.name.trim() ||
      !checks
    )
      throw new Error("execution constraint requires task, name and executable checks")
    if (!(Array.isArray(raw.sources) && raw.sources.length && raw.sources.every(executionPath)))
      throw new Error("execution constraint requires safe, nonempty source paths")
    if (checks.some((gate) => gate.inputs))
      throw new Error("execution constraint proofs must run uncached")
    return { task: raw.task, name: raw.name, sources: raw.sources as string[], checks }
  })
}

function parseOperations(value: unknown): ExecutionCheck["operations"] {
  if (value === undefined) return undefined
  if (
    !(Array.isArray(value) && value.length) ||
    value.some((operation) => !["edit", "copy", "shell"].includes(operation)) ||
    new Set(value).size !== value.length
  ) {
    throw new Error("execution operations must be a nonempty unique list of edit, copy or shell")
  }
  return value as ExecutionCheck["operations"]
}

function executionTasks(value: unknown): string[] {
  if (
    !(Array.isArray(value) && value.length) ||
    value.some((id) => typeof id !== "string" || !id) ||
    new Set(value).size !== value.length
  ) {
    throw new Error("execution check tasks must be a nonempty list of unique task ids")
  }
  return value as string[]
}

function parseFixtures(value: unknown): ExecutionCheck["fixtures"] {
  if (value === undefined) return undefined
  if (!Array.isArray(value))
    throw new Error("execution fixtures must be a list of source/target paths")
  const fixtures = value.map(parseFixture)
  if (new Set(fixtures.map((fixture) => fixture.target)).size !== fixtures.length)
    throw new Error("execution fixtures have duplicate targets")
  return fixtures
}

function parseFixture(value: unknown): { source: string; target: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("execution fixture must be a source/target object")
  const { source, target } = value as { source?: unknown; target?: unknown }
  if (
    !(executionPath(source) && executionPath(target)) ||
    (target.startsWith(".makina/") && !target.startsWith(".makina/lifecycle/"))
  ) {
    throw new Error(
      "execution fixtures require safe source/target paths outside Git and factory state",
    )
  }
  return { source, target }
}

/** Validate the entire pending-task execution route, not merely a baseline compatibility table. */
export function executionIssue(plan: Plan): string | undefined {
  const pending = plan.tasks.filter((task) => !task.gated && task.status !== "done")
  if (!plan.executionChecks?.length)
    return `plan ${plan.slug} must declare execution_checks covering every pending task's role, preparation and proof route`
  for (const check of plan.executionChecks) {
    const issue = executionCheckIssue(plan, check)
    if (issue) return issue
  }
  for (const task of pending) {
    if (plan.executionChecks.filter((check) => check.tasks.includes(task.id)).length !== 1)
      return `execution_checks must cover pending task '${task.id}' exactly once`
  }
  if (
    plan.executionChecks.filter((check) => check.tasks.includes(INTEGRATION_EXECUTION)).length !== 1
  )
    return "execution_checks must cover $integration exactly once"
  return undefined
}

function executionCheckIssue(plan: Plan, check: ExecutionCheck): string | undefined {
  if (check.actions?.length && check.role !== "architect")
    return `execution check '${check.name}' requires architect authority for shell actions`
  if (check.tasks.includes(INTEGRATION_EXECUTION)) {
    return integrationIssue(plan, check)
  }
  const represented = check.tasks.map((id) =>
    plan.tasks.find((task) => task.id === id && !task.gated),
  )
  if (represented.some((task) => !task))
    return `execution check '${check.name}' names an unknown or gated task`
  const tasks = (represented as Task[]).filter((task) => task.status !== "done")
  if (!tasks.length) return undefined
  if (tasks.some((task) => (task!.role === "architect" ? "architect" : "developer") !== check.role))
    return `execution check '${check.name}' does not match its tasks' implementation role`
  if (
    tasks.some((task) => !isDeepStrictEqual(task!.setupChecks ?? [], tasks[0]!.setupChecks ?? []))
  )
    return `execution check '${check.name}' groups tasks with different preparation routes`
  const authorityIssue = operationIssue(check)
  if (authorityIssue) return authorityIssue
  const constraintError = constraintIssue(
    check,
    tasks.map((task) => task.id),
  )
  if (constraintError) return constraintError
  if (
    !check.constraints &&
    tasks.some(
      (task) =>
        task!.checks?.length && !task!.checks.some((gate) => gate.command === check.command),
    )
  )
    return `execution check '${check.name}' must execute an actual approved packet check for each represented task, not a generic environment probe`
  return fixtureOwnershipIssue(plan, check, tasks as Task[])
}

function integrationIssue(plan: Plan, check: ExecutionCheck): string | undefined {
  if (check.tasks.length !== 1 || check.role !== "architect" || check.actions?.length)
    return "integration execution witness must name only $integration, use the architect role and rely on approved setup rather than shell actions"
  const constraintError = constraintIssue(check, [INTEGRATION_EXECUTION])
  if (constraintError) return constraintError
  if (
    !check.constraints &&
    plan.checks?.length &&
    !plan.checks.some((gate) => gate.command === check.command)
  )
    return `execution check '${check.name}' must execute an actual approved integration check, not a generic environment probe`
  return fixtureOwnershipIssue(plan, check, plan.tasks)
}

function constraintIssue(check: ExecutionCheck, pending: string[]): string | undefined {
  if (!check.constraints) return undefined // Legacy exact-gate witnesses remain explicit opt-in proofs.
  if (check.constraints.some((constraint) => !check.tasks.includes(constraint.task)))
    return `execution check '${check.name}' has a constraint for an unrepresented task`
  if (
    new Set(check.constraints.map((constraint) => `${constraint.task}/${constraint.name}`)).size !==
    check.constraints.length
  )
    return `execution check '${check.name}' has duplicate constraint identities`
  if (pending.some((id) => !check.constraints!.some((constraint) => constraint.task === id)))
    return `execution check '${check.name}' must supply source-specific constraints for every pending task`
  return undefined
}

function operationIssue(check: ExecutionCheck): string | undefined {
  if (!check.operations?.length)
    return `execution check '${check.name}' must declare the authoring operations required by its packets; host fixture seeding does not prove worker authority`
  if (check.role === "developer" && check.operations.some((operation) => operation !== "edit"))
    return `execution check '${check.name}' requires copy/shell authority: assign its tasks to an architect instead of relying on host-seeded fixtures`
  if (check.actions?.length && !check.operations.includes("shell"))
    return `execution check '${check.name}' must declare shell operations for its architect actions`
  if (check.operations.some((operation) => operation !== "edit") && !check.actions?.length)
    return `execution check '${check.name}' must demonstrate its copy/shell operations with approved architect actions, not host fixture seeding`
  return undefined
}

function fixtureOwnershipIssue(
  plan: Plan,
  check: ExecutionCheck,
  tasks: Task[],
): string | undefined {
  const closures = check.tasks.includes(INTEGRATION_EXECUTION)
    ? [plan.tasks.flatMap((task) => task.touches)]
    : tasks.map((task) => prerequisitePaths(plan, task))
  for (const fixture of check.fixtures ?? []) {
    if (
      !fixture.source.startsWith(`docs/plans/${plan.slug}/`) ||
      fixture.target.startsWith("docs/plans/") ||
      !(
        fixture.target.startsWith(".makina/lifecycle/") ||
        closures.every((paths) => paths.some((path) => new Bun.Glob(path).match(fixture.target)))
      )
    ) {
      return `execution check '${check.name}' fixture must use approved plan sources and task/prerequisite-owned targets`
    }
  }
  return undefined
}

function prerequisitePaths(plan: Plan, root: Task): string[] {
  const allowed = new Set<string>()
  const visit = (task: Task): void => {
    if (allowed.has(task.id)) return
    allowed.add(task.id)
    for (const id of task.dependsOn) visit(plan.tasks.find((candidate) => candidate.id === id)!)
  }
  visit(root)
  return plan.tasks.filter((task) => allowed.has(task.id)).flatMap((task) => task.touches)
}
