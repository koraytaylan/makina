import { AsyncLocalStorage } from "node:async_hooks"
import { join } from "node:path"

import { REQUEST_ID_KEY } from "@makina/core/externalKeys.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import type {
  CheckoutOnlyShellScope,
  Confinement,
  WritableScope,
} from "@makina/core/roleConfinement.ts"
import { xdgDataHome } from "@makina/core/stateHome.ts"

interface RoleEnvironment {
  owner: symbol
  variables: Record<string, string>
  /** Where the role may write; absent for an environment registered before confinement existed. */
  confinement?: Confinement
  /** Whether its shell commands run in the platform's sandbox enforcing the confinement. */
  sandboxed?: boolean
  /** What a sandboxed shell of a role not confined to its checkout may write beyond its own trees. */
  writable?: WritableScope
  /** Tool call ids and reasoning hashes whose payloads this role's requests no longer resend. */
  clearedContext?: Set<string>
  /** Present for a role confined to its checkout (confinesToCheckout): what its shell hides and keeps. */
  checkoutOnly?: CheckoutOnlyScope
  /** Model steps one turn may spend; a step past it fails the turn. */
  stepLimit?: number
  /** Model steps of the current turn. */
  steps?: number
  /** Timestamp of the most recent model step or tool event observed for this role. */
  lastActivityAt?: number
  /** Count of native tool executions currently running for this role. */
  activeTools?: number
  /** Temporary `core.excludesFile` hiding host-planted placeholders during a shell command. */
  excludesFile?: string
}

/**
 * A checkout-only role's shell scope. Without a sandbox that can hide the rest of the host its shell
 * keeps the plain write confinement, so a shell-capable architect is never left without a shell.
 */
interface CheckoutOnlyScope extends CheckoutOnlyShellScope {
  sandboxed: boolean
}

/**
 * Where OpenCode saves a truncated tool output for the role to page through with read or grep; the one
 * tree outside its checkout a checkout-only role still reads.
 */
function toolOutputDirectory(): string {
  return join(xdgDataHome(), "opencode", "tool-output")
}

/** One held session step; `held` is what the host's `context` hook awaits. */
interface HeldExecution {
  owner: symbol
  engage: () => void
  held: Promise<never>
}

interface EnvironmentRegistry {
  sessions: Map<string, RoleEnvironment>
  execution: AsyncLocalStorage<RoleEnvironment | undefined>
  prompts: Map<string, { [REQUEST_ID_KEY]?: string; observed: Set<string> }>
  holds: Map<string, HeldExecution & { release: () => void }>
}

function environmentRegistry(): EnvironmentRegistry {
  const registry = reloadSafeRegistry<EnvironmentRegistry>("role-shell-environments", () => ({
    sessions: new Map(),
    execution: new AsyncLocalStorage(),
    prompts: new Map(),
    holds: new Map(),
  }))
  // A registry created by an older module version may predate prompt or hold tracking.
  registry.prompts ??= new Map()
  registry.holds ??= new Map()
  return registry
}

/**
 * Remove every environment, admission and hold record this adapter owns from
 * the process-global registry; a reloaded instance cannot clear another owner's
 * entries, so stale variables (such as a disposed TMPDIR) would otherwise
 * outlive the adapter, and a released hold fails its step instead of letting it
 * reach a model. Other owners' entries stay untouched.
 */
function purgeOwnedEnvironments(registry: EnvironmentRegistry, owner: symbol): Promise<void> {
  for (const [sessionId, environment] of registry.sessions) {
    if (environment.owner === owner) {
      registry.sessions.delete(sessionId)
      registry.prompts.delete(sessionId)
    }
  }
  for (const hold of registry.holds.values()) {
    if (hold.owner === owner) {
      hold.release()
    }
  }
  return Promise.resolve()
}

export {
  type CheckoutOnlyScope,
  type EnvironmentRegistry,
  environmentRegistry,
  purgeOwnedEnvironments,
  type RoleEnvironment,
  toolOutputDirectory,
}
