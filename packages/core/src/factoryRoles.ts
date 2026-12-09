import { MAKINA_PERMISSIONS } from "./permissions.ts"
import { CHECKOUT_ONLY_RULE } from "./roleCheckoutOnly.ts"
import type { PermissionRule, Plan, Task } from "./types.ts"
import { ACTIONS_PAST_THE_ROLE_SESSION, architectVerificationRules } from "./verification.ts"

/**
 * Developer and reviewer tool rules: raw shell is denied entirely, so git
 * history stays host-owned and configured lightweight checks reach the host
 * only through `makina_verify`; role subagents never spawn further subagents
 * or start nested implementation runs.
 */
const ROLE_TOOL_RULES: readonly PermissionRule[] = [
  { action: "shell", resource: "*", effect: "deny" },
  { action: MAKINA_PERMISSIONS.verify, resource: "*", effect: "allow" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: MAKINA_PERMISSIONS.implement, resource: "*", effect: "deny" },
]

/**
 * The plan record is host-owned: during a run no role subagent may edit any
 * file under the plan directory — PLAN.md, ARCHITECTURE.md, STATUS.md, or a
 * task packet. Only the factory writes status and merged_as, through its own
 * filesystem calls rather than the agent permission surface. Both the
 * repository-relative and any-prefix forms are denied so the rule matches
 * whether the edit resource is reported relative to the session directory or
 * absolute.
 */
function planRecordRules(plan: Plan): PermissionRule[] {
  return [
    { action: "edit", resource: `${plan.relPath}/**`, effect: "deny" },
    { action: "edit", resource: `**/${plan.relPath}/**`, effect: "deny" },
  ]
}

/**
 * Developers build, but never edit the plan record and never write git history.
 * A developer of a known task edits only that task's exact touches: a junior task
 * is bounded to the files it names, so any other edit is refused by the host.
 * Nothing outside its own checkout is read, searched or written (CHECKOUT_ONLY_RULE).
 */
function developerRules(plan: Plan, task?: Task): PermissionRule[] {
  return [
    { action: "*", resource: "*", effect: "deny" },
    ...["read", "grep", "glob", "execute"].map(
      (action): PermissionRule => ({ action, resource: "*", effect: "allow" }),
    ),
    ...taskEditRules(task),
    ...ROLE_TOOL_RULES,
    ...planRecordRules(plan),
    CHECKOUT_ONLY_RULE,
  ]
}

/** Edits allowed everywhere without a task; with one, denied everywhere except its exact touches. */
function taskEditRules(task: Task | undefined): PermissionRule[] {
  if (task === undefined) {
    return [{ action: "edit", resource: "*", effect: "allow" }]
  }
  return [
    { action: "edit", resource: "*", effect: "deny" },
    ...task.touches.map(
      (touch): PermissionRule => ({ action: "edit", resource: touch, effect: "allow" }),
    ),
  ]
}

/** Reviewers judge but never build: all edits denied, on top of the developer denials. */
function reviewerRules(plan: Plan): PermissionRule[] {
  return [...developerRules(plan), { action: "edit", resource: "*", effect: "deny" }]
}

/**
 * Tools an implementing factory architect (task takeover, integration fixer,
 * plan amender) must never call: every action of ACTIONS_PAST_THE_ROLE_SESSION,
 * and the lifecycle tools, since a nested task, implementation, repair or
 * planning run would mutate host-owned Git and run state from inside a role, and
 * the watch tool would start runs and choose which tracker items become work.
 */
const IMPLEMENTING_ARCHITECT_DENIED_ACTIONS: readonly string[] = [
  ...ACTIONS_PAST_THE_ROLE_SESSION,
  MAKINA_PERMISSIONS.implement,
  MAKINA_PERMISSIONS.repair,
  MAKINA_PERMISSIONS.repairFeedback,
  MAKINA_PERMISSIONS.plan,
  MAKINA_PERMISSIONS.watch,
]

/**
 * Implementing architects keep the unrestricted verification and edit
 * authority their work needs, while nested lifecycle runs and every action that
 * reaches past the role's own session are denied after the allow rule. Repair
 * architects reuse these rules (see `repairPermissions` in
 * repairRoles.ts) with only the makina_repair denial dropped, for the locked
 * recovery path the repair packet requires. Like every factory role, they reach
 * nothing outside their own checkout (CHECKOUT_ONLY_RULE).
 */
function implementingArchitectRules(): PermissionRule[] {
  return [
    ...architectVerificationRules(),
    ...IMPLEMENTING_ARCHITECT_DENIED_ACTIONS.map(
      (action): PermissionRule => ({ action, resource: "*", effect: "deny" }),
    ),
    CHECKOUT_ONLY_RULE,
  ]
}

export { developerRules, implementingArchitectRules, reviewerRules }
