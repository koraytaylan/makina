/** Role verification authority: bound check catalogs, the shell exemption and read-only architect rules. */
import { countOf } from "./countText.ts"
import { MAKINA_PERMISSIONS, VERIFY_ALL_ARGUMENT } from "./permissions.ts"
import { sweepKey } from "./planChecks.ts"
import { CHECKOUT_ONLY_RULE } from "./roleCheckoutOnly.ts"
import type { Gate, PermissionRule } from "./types.ts"
import { type VerificationPolicy, verificationRegistry } from "./verificationRegistry.ts"

/**
 * Bind a role to exactly the host-selected check catalog; the host, not the
 * gate's scope, decides which gates a role may request. `allowShell` is the
 * explicit host-authorized architect exemption from the raw-shell restriction.
 */
function bindVerification(
  sessionId: string,
  directory: string,
  gates: Gate[],
  allowShell = false,
): void {
  verificationRegistry().sessions.set(sessionId, {
    directory,
    allowShell,
    activity: { revision: 0, calls: new Set() },
    gates: gates.map((gate) => structuredClone(gate)),
  })
}

/** Remove authority only after the child has stopped. */
function clearVerification(sessionId: string): void {
  verificationRegistry().sessions.delete(sessionId)
}

/** Architects are exempt from the worker shell restriction. */
function verificationShellRestricted(sessionId: string): boolean {
  const policy = verificationRegistry().sessions.get(sessionId)
  return policy !== undefined && !policy.allowShell
}

/** Architects have no plugin-imposed tool restrictions; host acceptance remains independent. */
function architectVerificationRules(): PermissionRule[] {
  return [{ action: "*", resource: "*", effect: "allow" }]
}

/**
 * Host actions that reach past the session a role is registered under, which no architect takes, whether
 * it edits or only reads. A native subagent is a session no role registry holds. A schedule wakes the
 * session later and runs its shell check in the host's own process. A session move takes the session out
 * of the checkout its file tools are judged against. A worktree is created by the host's process in the
 * shared Git directory. A generated image is written by a background job of the host's process, beside the
 * path the call names and from files the call names, and the job's notice wakes the session when it ends.
 * The terminal UI's two tools, which it offers only under its `experimental.client-mcp` setting, open a
 * terminal in the person's own interface and type into it: a shell of the person's, in no sandbox.
 * None of them runs under the role's sandbox, its environment without the service secrets, its write
 * confinement, its step limit or its pinned model, so each is denied after the architect allow. The names
 * are the ids OpenCode gives its own tools.
 */
const ACTIONS_PAST_THE_ROLE_SESSION: readonly string[] = [
  "subagent",
  "opencode_session_move",
  "opencode_schedule_create",
  "opencode_worktree_create",
  "experimental_image_generate",
  "tui_open_terminal",
  "tui_write_terminal",
]

/**
 * Side effects a read-only architect (integration or final reviewer, task
 * consultation, repair review) must never take: edits, every action of
 * {@link ACTIONS_PAST_THE_ROLE_SESSION}, nested lifecycle runs and factory
 * settings changes. Each is a host-owned Git, plan-record or lifecycle mutation
 * that a read-only snapshot comparison of the reviewed checkout cannot observe,
 * so it is denied up front.
 */
const READ_ONLY_ARCHITECT_DENIED_ACTIONS: readonly string[] = [
  "edit",
  ...ACTIONS_PAST_THE_ROLE_SESSION,
  MAKINA_PERMISSIONS.implement,
  MAKINA_PERMISSIONS.repair,
  MAKINA_PERMISSIONS.repairFeedback,
  MAKINA_PERMISSIONS.plan,
  MAKINA_PERMISSIONS.config,
  MAKINA_PERMISSIONS.watch,
]

/**
 * Read-only architects keep the architect's verification authority (bounded
 * shell diagnostics and any configured gate) while every side effect in
 * {@link READ_ONLY_ARCHITECT_DENIED_ACTIONS} is denied after the allow rule,
 * so read-only scope is enforced rather than only detected afterwards, and
 * nothing outside the reviewed checkout is reached (CHECKOUT_ONLY_RULE).
 */
function readOnlyArchitectRules(): PermissionRule[] {
  return [
    ...architectVerificationRules(),
    ...READ_ONLY_ARCHITECT_DENIED_ACTIONS.map(
      (action): PermissionRule => ({ action, resource: "*", effect: "deny" }),
    ),
    CHECKOUT_ONLY_RULE,
  ]
}

/** Why a session no factory role is bound to cannot verify. */
const UNBOUND_VERIFICATION_ERROR = "verification is available only to active factory roles"

/** The `makina_verify` refusal for a check name that is not a string. */
const NON_STRING_CHECK_NAME_ERROR = "name must be a string"

/** The `makina_verify` refusal for an `all` flag that is not a boolean. */
const NON_BOOLEAN_ALL_ERROR = `${VERIFY_ALL_ARGUMENT} must be a boolean`

/** The `makina_verify` refusal for a request naming one check and all checks at once. */
const CHECK_SELECTION_ERROR = "request either one check by name or all checks, not both"

/** The largest number of gate names a refusal names, so a long catalog stays a bounded message. */
const MAX_NAMED_GATES = 8

/**
 * Why a role cannot run the named gate: the gate is not in the role's catalog, and the catalog the
 * role may request is named, so the role never has to guess which gate to run instead.
 */
function unapprovedGateError(name: string, approved: readonly string[]): string {
  const named = approved.slice(0, MAX_NAMED_GATES)
  const rest = approved.length - named.length
  let catalog = "none"
  if (named.length > 0) {
    catalog = named.join(", ")
  }
  let more = ""
  if (rest > 0) {
    more = ` and ${countOf(rest, "more")}`
  }
  return `gate '${name}' is not an approved check for this role; this role may request: ${catalog}${more}`
}

/** Resolve an approved name to the sweep's first equivalent gate so both use one proof key. */
function roleVerification(sessionId: string, name?: string): VerificationPolicy {
  const policy = verificationRegistry().sessions.get(sessionId)
  if (!policy) {
    throw new Error(UNBOUND_VERIFICATION_ERROR)
  }
  // A role bound before a reload can predate activity tracking. All catalog subsets share that state.
  policy.activity ??= { revision: 0, calls: new Set() }
  if (name === undefined) {
    return policy
  }
  const gate = policy.gates.find((candidate) => candidate.name === name)
  if (!gate) {
    throw new Error(
      unapprovedGateError(
        name,
        policy.gates.map((candidate) => candidate.name),
      ),
    )
  }
  if (gate.requestOnly) {
    return { ...policy, gates: [gate] }
  }
  const key = sweepKey(gate)
  const first = policy.gates.find(
    (candidate) => !candidate.requestOnly && sweepKey(candidate) === key,
  )
  return { ...policy, gates: [first ?? gate] }
}

export {
  ACTIONS_PAST_THE_ROLE_SESSION,
  architectVerificationRules,
  bindVerification,
  CHECK_SELECTION_ERROR,
  clearVerification,
  NON_BOOLEAN_ALL_ERROR,
  NON_STRING_CHECK_NAME_ERROR,
  READ_ONLY_ARCHITECT_DENIED_ACTIONS,
  readOnlyArchitectRules,
  roleVerification,
  UNBOUND_VERIFICATION_ERROR,
  unapprovedGateError,
  verificationShellRestricted,
}
