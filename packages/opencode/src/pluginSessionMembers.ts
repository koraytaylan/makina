import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { type HostEnvironment, hostEnvironment } from "@makina/core/hostEnvironment.ts"
import {
  checkoutOnlySandboxAvailable,
  checkoutOnlyShellScope,
  confinesToCheckout,
  readableTreeRules,
  roleWritableScope,
} from "@makina/core/roleCheckoutOnly.ts"
import {
  type Confinement,
  roleConfinement,
  sandboxAvailable,
  type WritableScope,
} from "@makina/core/roleConfinement.ts"
import type { SessionSpec } from "@makina/core/sessionShapes.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { OPENCODE_MODEL_GRAMMAR, parseModelRef } from "./modelGrammar.ts"
import type { CheckoutOnlyScope, EnvironmentRegistry } from "./pluginSessionRegistry.ts"
import { toolOutputDirectory } from "./pluginSessionRegistry.ts"
import { journalNativeRows, sessionInfoOf, transcriptOf } from "./pluginSessionTranscript.ts"

/** OpenCode's built-in agent, which every role session runs under. */
const OPENCODE_ROLE_AGENT = "build"

/** What a checkout-only role's shell hides and keeps writable, and whether the host can sandbox it so. */
async function checkoutOnlyScope(
  confinement: Confinement,
  variables: Record<string, string>,
  environment: HostEnvironment,
): Promise<CheckoutOnlyScope> {
  const [sandboxed, scope] = await Promise.all([
    checkoutOnlySandboxAvailable(confinement.checkout),
    // The shell inherits the host's environment under the role's variables, agent sockets included.
    checkoutOnlyShellScope(confinement, { ...environment, ...variables }),
  ])
  return { sandboxed, ...scope }
}

/**
 * The role-environment members: a role's variables and confinement bound to its checkout, and their clearing.
 * A role's shell scope is derived from `environment`, the host's, under the role's own variables.
 */
function roleEnvironmentMembers(
  registry: EnvironmentRegistry,
  owner: symbol,
  environment: HostEnvironment = hostEnvironment(),
) {
  return {
    environment: async (
      input: {
        [SESSION_ID_FIELD]: string
        variables: Record<string, string>
        checkout: string
        checkoutOnly?: boolean
        stepLimit?: number
      },
      options?: { signal?: AbortSignal },
    ) => {
      options?.signal?.throwIfAborted()
      const [confinement, sandboxed] = await Promise.all([
        roleConfinement(input.checkout),
        sandboxAvailable(input.checkout),
      ])
      let checkoutOnly: CheckoutOnlyScope | undefined
      let writable: WritableScope | undefined
      if (input.checkoutOnly === true) {
        checkoutOnly = await checkoutOnlyScope(confinement, input.variables, environment)
      } else {
        // The shell inherits the host's environment under the role's variables, as checkoutOnlyScope does.
        writable = (await roleWritableScope(confinement, { ...environment, ...input.variables }))
          .scope
      }
      options?.signal?.throwIfAborted()
      registry.sessions.set(input.sessionID, {
        owner,
        variables: { ...input.variables },
        confinement,
        sandboxed,
        checkoutOnly,
        writable,
        stepLimit: input.stepLimit,
      })
    },
    clearEnvironment: (input: { [SESSION_ID_FIELD]: string }) => {
      if (registry.sessions.get(input.sessionID)?.owner === owner) {
        registry.sessions.delete(input.sessionID)
        registry.prompts.delete(input.sessionID)
      }
      return Promise.resolve()
    },
    activity: (input: { [SESSION_ID_FIELD]: string }) => {
      const role = registry.sessions.get(input.sessionID)
      if (role === undefined) {
        return
      }
      let state = "idle"
      if ((role.activeTools ?? 0) > 0) {
        state = "busy"
      }
      return `${role.lastActivityAt ?? 0}:${state}`
    },
  }
}

/**
 * A role's rules as OpenCode receives them: a checkout-only role (confinesToCheckout) may still page
 * through its own truncated tool outputs, which OpenCode saves outside the checkout.
 */
function hostPermissions(rules: SessionSpec["rules"]): SessionSpec["rules"] {
  if (!confinesToCheckout(rules)) {
    return rules
  }
  return [...rules, ...readableTreeRules([toolOutputDirectory()])]
}

/**
 * The host-neutral members core reads, mapped onto OpenCode's native session records: a create
 * binds its checkout through the native location, and reads return the neutral session and transcript shapes.
 */
function neutralSessionMembers(native: PluginContext["session"]) {
  return {
    modelGrammar: OPENCODE_MODEL_GRAMMAR,
    create: async (spec: SessionSpec, options?: { signal?: AbortSignal }) => {
      let choice: ReturnType<typeof parseModelRef> | undefined
      if (spec.model === "") {
        choice = undefined
      } else {
        choice = parseModelRef(spec.model)
      }
      const input: Record<string, unknown> = {
        title: spec.title,
        agent: OPENCODE_ROLE_AGENT,
        location: { directory: spec.directory },
        permissions: hostPermissions(spec.rules),
        // An empty model leaves the host default in place, as an anchor with no parent model does.
        model: choice,
      }
      if (spec.parentId) {
        input.parentID = spec.parentId
      }
      const created = await native.create(input as Parameters<typeof native.create>[0], options)
      return created
    },
    get: async (input: { [SESSION_ID_FIELD]: string }, options?: { signal?: AbortSignal }) => {
      const record: unknown = await native.get(input, options)
      return sessionInfoOf(input.sessionID, record)
    },
    context: async (input: { [SESSION_ID_FIELD]: string }, options?: { signal?: AbortSignal }) => {
      const messages: unknown = await native.context(input, options)
      journalNativeRows(input.sessionID, messages)
      return transcriptOf(messages)
    },
  }
}

export { neutralSessionMembers, roleEnvironmentMembers }
