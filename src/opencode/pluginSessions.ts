import { AsyncLocalStorage } from "node:async_hooks"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { ToolEditor } from "@opencode/plugin/promise/tool"
import { checkoutSnapshot } from "../checkoutSnapshot.ts"
import { clearOldToolOutputs } from "../contextBudget.ts"
import { disposeInOrder, failAfterCleanup } from "../dispose.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import { noop } from "../noop.ts"
import { MAKINA_TOOL_NAMESPACE } from "../permissions.ts"
import type { MakinaTool } from "../plugin.ts"
import { isPlainRecord } from "../record.ts"
import {
  type Confinement,
  confinedCommand,
  confinedWriteAllowed,
  confinementRefusal,
  roleConfinement,
  sandboxAvailable,
} from "../roleConfinement.ts"
import type { PromptInput, SessionApi } from "../sessions.ts"
import { verificationShellRestricted } from "../verification.ts"
import { verifyToolDefinition } from "../verifyTool.ts"
import {
  type ExecutionHold,
  isAnchorTranscript,
  type OpenCodeSessionApi,
} from "./locationAnchor.ts"

/** Add one core tool under the makina namespace, with its permission when it has one. */
export function addMakinaTool(editor: ToolEditor, tool: MakinaTool): void {
  const { name, description, input, permission, execute } = tool
  const options: { namespace: string; permission?: string } = {
    namespace: MAKINA_TOOL_NAMESPACE.name,
  }
  if (permission !== undefined) {
    options.permission = permission
  }
  editor.add({ name, description, input, options, execute })
}

interface RoleEnvironment {
  owner: symbol
  variables: Record<string, string>
  /** Where the role may write; absent for an environment registered before confinement existed. */
  confinement?: Confinement
  /** Whether its shell commands run in a bubblewrap sandbox enforcing the confinement. */
  sandboxed?: boolean
  /** Tool call ids whose outputs this role's requests no longer resend. */
  clearedToolOutputs?: Set<string>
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
  prompts: Map<string, { requestID?: string; observed: Set<string> }>
  holds: Map<string, HeldExecution & { release: () => void }>
}

/** Owner named in the aggregated failure of session adapter teardown. */
const ADAPTER_CLEANUP_LABEL = "makina session adapter"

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

/** Adapt native sessions using supported tool/shell hooks; native SessionDomain has no environment setter. */
export async function pluginSessions(context: PluginContext): Promise<{
  api: OpenCodeSessionApi
  dispose: () => Promise<void>
}> {
  const registry = environmentRegistry()
  const owner = Symbol("makina-plugin-session-owner")
  const shell = await context.shell.hook("create.before", (event) => {
    const role = registry.execution.getStore()
    if (!role) {
      return
    }
    Object.assign(event.env, role.variables)
    if (role.confinement && role.sandboxed) {
      event.command = confinedCommand(event.command, event.shell, role.confinement)
    }
  })
  let admissions: Awaited<ReturnType<typeof registerAdmissions>>
  try {
    admissions = await registerAdmissions(context, registry)
  } catch (error) {
    return failAfterCleanup(error, [() => shell.dispose()], ADAPTER_CLEANUP_LABEL)
  }
  let holds: Awaited<ReturnType<typeof registerHolds>>
  try {
    holds = await registerHolds(context, registry)
  } catch (error) {
    return failAfterCleanup(
      error,
      [() => admissions.dispose(), () => shell.dispose()],
      ADAPTER_CLEANUP_LABEL,
    )
  }
  try {
    const tools = await registerTools(context, registry)
    return {
      api: sessionAdapter(context, registry, owner),
      dispose: () =>
        disposeInOrder(
          [
            () => tools.dispose(),
            () => holds.dispose(),
            () => admissions.dispose(),
            () => shell.dispose(),
            () => purgeOwnedEnvironments(registry, owner),
          ],
          ADAPTER_CLEANUP_LABEL,
        ),
    }
  } catch (error) {
    return failAfterCleanup(
      error,
      [() => holds.dispose(), () => admissions.dispose(), () => shell.dispose()],
      ADAPTER_CLEANUP_LABEL,
    )
  }
}

/** Native file tools whose path argument writes; a confined role may write only inside its checkout. */
const WRITING_FILE_TOOLS = ["edit", "write"] as const

/** Register the makina verification tool and the role-scoped shell and file-tool wrappers. */
function registerTools(context: PluginContext, registry: EnvironmentRegistry) {
  return context.tool.transform((editor) => {
    editor.namespace(MAKINA_TOOL_NAMESPACE)
    addMakinaTool(editor, verifyToolDefinition())
    editor.update("shell", (tool) => {
      const execute = tool.execute
      tool.execute = (input, execution) => {
        if (verificationShellRestricted(execution.sessionID))
          throw new Error(
            "factory workers cannot run raw shell; use makina_verify for an approved lightweight check",
          )
        const role = registry.sessions.get(execution.sessionID)
        if (!role) {
          return registry.execution.run(undefined, () => execute(input, execution))
        }
        const run = () =>
          registry.execution.run(role, () => execute(foregroundShell(input), execution))
        if (role.confinement && !role.sandboxed) {
          return detectedShell(role.confinement, run)
        }
        return run()
      }
    })
    for (const name of WRITING_FILE_TOOLS) {
      editor.update(name, (tool) => {
        const { execute } = tool
        tool.execute = async (input, execution) => {
          const confinement = registry.sessions.get(execution.sessionID)?.confinement
          if (confinement) {
            await assertConfinedWrite(input, confinement)
          }
          return execute(input, execution)
        }
      })
    }
  })
}

/** Refuse a file-tool write whose path lies in the repository outside the role's checkout. */
async function assertConfinedWrite(input: unknown, confinement: Confinement): Promise<void> {
  if (!isPlainRecord(input)) {
    return
  }
  const path = input.path ?? input.filePath
  if (typeof path !== "string") {
    return
  }
  if (!(await confinedWriteAllowed(path, confinement.checkout, confinement))) {
    throw new Error(confinementRefusal(path, confinement))
  }
}

/**
 * Without a sandbox, detect instead of prevent: a role shell command that
 * changed the repository's main working tree fails, naming the confinement, so
 * the role restores what it wrote rather than leaving it for the next run.
 */
async function detectedShell<T>(confinement: Confinement, run: () => Promise<T>): Promise<T> {
  if (confinement.repository === confinement.checkout) {
    return run()
  }
  const before = await checkoutSnapshot(confinement.repository)
  const result = await run()
  if ((await checkoutSnapshot(confinement.repository)) !== before) {
    throw new Error(confinementRefusal(confinement.repository, confinement))
  }
  return result
}

/**
 * Run a role's shell command in the foreground. Interrupting a role cancels its
 * foreground job, but a background job outlives the interrupt, and the host's
 * completion notice then restarts the stopped role's turn, which may by then be
 * acting in a checkout it no longer owns. A background request keeps its default
 * of no command timeout; the role turn's own bound still applies.
 */
function foregroundShell(input: unknown): unknown {
  if (!(isPlainRecord(input) && input.background === true)) {
    return input
  }
  return { ...input, background: false, timeout: input.timeout ?? 0 }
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
    if (environment.owner !== owner) continue
    registry.sessions.delete(sessionId)
    registry.prompts.delete(sessionId)
  }
  for (const hold of registry.holds.values()) {
    if (hold.owner === owner) {
      hold.release()
    }
  }
  return Promise.resolve()
}

/**
 * Hold registered sessions' steps in the host's `context` hook, which runs inside
 * the session's execution before any model request. A location anchor no live
 * hold claims (a turn the host resumed after a restart) fails at once, so it
 * never reaches a model either. A factory role's request is bounded by clearing
 * its oldest tool outputs; the stored transcript is never changed.
 */
function registerHolds(context: PluginContext, registry: EnvironmentRegistry) {
  return context.session.hook("context", (event: SessionContext) => {
    const hold = registry.holds.get(event.sessionID)
    if (hold) {
      hold.engage()
      return hold.held
    }
    if (isAnchorTranscript(event.messages)) {
      throw new Error("refused: this location anchor's background run is no longer active")
    }
    const role = registry.sessions.get(event.sessionID)
    if (role) {
      role.clearedToolOutputs ??= new Set()
      clearOldToolOutputs(event.messages, role.clearedToolOutputs)
    }
  })
}

/** Register a hold for `sessionID`; releasing it fails the held step and forgets it. */
function holdExecution(
  registry: EnvironmentRegistry,
  owner: symbol,
  sessionId: string,
): ExecutionHold {
  registry.holds.get(sessionId)?.release()
  let engage: () => void = noop
  const engaged = new Promise<void>((resolve) => {
    engage = resolve
  })
  let fail: (error: Error) => void = noop
  const held = new Promise<never>((_resolve, reject) => {
    fail = reject
  })
  // The host may already have abandoned the step (interrupted), leaving no awaiter.
  held.catch(noop)
  const release = (): void => {
    if (registry.holds.get(sessionId)?.held === held) {
      registry.holds.delete(sessionId)
    }
    fail(new Error("makina released this location anchor"))
  }
  registry.holds.set(sessionId, { owner, engage, held, release })
  return { engaged, release }
}

/** Record each admitted prompt message so delivery can prove host-observed admission. */
function registerAdmissions(context: PluginContext, registry: EnvironmentRegistry) {
  return context.session.hook("prompt", (event) => {
    registry.prompts.get(event.sessionID)?.observed.add(event.messageID)
  })
}

/** Whether the admission hook observed a request other than the queried prompt in that session. */
function foreignAdmission(
  registry: EnvironmentRegistry,
): NonNullable<SessionApi["foreignAdmission"]> {
  return (input) =>
    [...(registry.prompts.get(input.sessionID)?.observed ?? [])].some((id) => id !== input.promptID)
}

/**
 * The native session domain with the adapter's capabilities. The native members
 * other than `prompt` are checked for assignability; `prompt` is asserted, since
 * core forwards attachments solely from this host's own command invocations.
 */
function sessionAdapter(
  context: PluginContext,
  registry: EnvironmentRegistry,
  owner: symbol,
): OpenCodeSessionApi {
  return new Proxy(context.session, {
    get(target, key) {
      if (key === "ownsCompactedTurn")
        return (input: { sessionID: string; promptID: string }) => {
          const admission = registry.prompts.get(input.sessionID)
          return (
            registry.sessions.has(input.sessionID) &&
            admission?.observed.size === 1 &&
            admission.observed.has(input.promptID)
          )
        }
      if (key === "foreignAdmission") {
        return foreignAdmission(registry)
      }
      if (key === "holdExecution") {
        return (input: { sessionID: string }) => holdExecution(registry, owner, input.sessionID)
      }
      if (key === "prompt")
        return (input: PromptInput, options?: { signal?: AbortSignal }) => {
          if (
            registry.sessions.has(input.sessionID) &&
            registry.prompts.get(input.sessionID)?.requestID !== input.id
          )
            registry.prompts.set(input.sessionID, { requestID: input.id, observed: new Set() })
          return target.prompt(input as Parameters<typeof target.prompt>[0], options)
        }
      if (key === "environment")
        return async (
          input: { sessionID: string; variables: Record<string, string>; checkout: string },
          options?: { signal?: AbortSignal },
        ) => {
          options?.signal?.throwIfAborted()
          const [confinement, sandboxed] = await Promise.all([
            roleConfinement(input.checkout),
            sandboxAvailable(input.checkout),
          ])
          options?.signal?.throwIfAborted()
          registry.sessions.set(input.sessionID, {
            owner,
            variables: { ...input.variables },
            confinement,
            sandboxed,
          })
        }
      if (key === "clearEnvironment")
        return (input: { sessionID: string }) => {
          if (registry.sessions.get(input.sessionID)?.owner === owner) {
            registry.sessions.delete(input.sessionID)
            registry.prompts.delete(input.sessionID)
          }
          return Promise.resolve()
        }
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  }) satisfies Omit<SessionApi, "prompt"> as OpenCodeSessionApi
}
