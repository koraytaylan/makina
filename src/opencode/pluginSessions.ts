import { AsyncLocalStorage } from "node:async_hooks"
import { join, resolve as resolvePath } from "node:path"
import { env as processEnvironment } from "node:process"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { ToolEditor } from "@opencode/plugin/promise/tool"
import { checkoutSnapshot } from "../checkoutSnapshot.ts"
import { clearOldContext } from "../contextBudget.ts"
import { disposeInOrder, failAfterCleanup } from "../dispose.ts"
import { refusalOf } from "../errorMessage.ts"
import { PROMPT_ID_KEY, REQUEST_ID_KEY, SESSION_ID_FIELD } from "../externalKeys.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import { noop } from "../noop.ts"
import { MAKINA_PERMISSIONS, MAKINA_TOOL_NAMESPACE } from "../permissions.ts"
import type { MakinaTool } from "../plugin.ts"
import { isPlainRecord } from "../record.ts"
import {
  checkoutOnlyRefusal,
  checkoutOnlySandboxAvailable,
  checkoutOnlyShellScope,
  confinesToCheckout,
  globStaticDirectory,
  readableTreeRules,
  roleReadable,
  roleWritableScope,
} from "../roleCheckoutOnly.ts"
import {
  type CheckoutOnlyShellScope,
  type Confinement,
  checkoutOnlyCommand,
  confinedCommand,
  confinedWriteRefusal,
  confinementRefusal,
  roleConfinement,
  sandboxAvailable,
  type WritableScope,
} from "../roleConfinement.ts"
import type { SessionInfo, SessionSpec, TranscriptMessage, TurnOutcome } from "../sessionShapes.ts"
import type { PromptInput, SessionApi } from "../sessions.ts"
import { xdgDataHome } from "../stateHome.ts"
import type { TokenTotals } from "../tokenUsage.ts"
import { verificationShellRestricted } from "../verification.ts"
import { verifyToolDefinition } from "../verifyTool.ts"
import {
  type ExecutionHold,
  isAnchorTranscript,
  type OpenCodeSessionApi,
} from "./locationAnchor.ts"
import { OPENCODE_MODEL_GRAMMAR, parseModelRef } from "./modelGrammar.ts"

/** Add one core tool under the makina namespace, with its permission when it has one. */
function addMakinaTool(editor: ToolEditor, tool: MakinaTool): void {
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
  /** What a sandboxed shell of a role not confined to its checkout may write beyond its own trees. */
  writable?: WritableScope
  /** Tool call ids and reasoning hashes whose payloads this role's requests no longer resend. */
  clearedContext?: Set<string>
  /** Present for a role confined to its checkout (confinesToCheckout): what its shell hides and keeps. */
  checkoutOnly?: CheckoutOnlyScope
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

/** Owner named in the aggregated failure of session adapter teardown. */
const ADAPTER_CLEANUP_LABEL = "makina session adapter"

/** OpenCode's built-in agent, which every role session runs under. */
const OPENCODE_ROLE_AGENT = "build"

/** The turn outcomes a host idle row may report; any other outcome is not a turn result. */
const TURN_OUTCOMES: readonly TurnOutcome[] = ["succeeded", "failed", "interrupted"]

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
 * A role shell command in its sandbox: a checkout-only role's shell in the checkout-only view, any other
 * sandboxed confined role's in the plain view, and the command unchanged for a role without a sandbox, which
 * keeps the plain write confinement.
 */
function sandboxedRoleCommand(role: RoleEnvironment, command: string, shell: string): string {
  if (role.confinement && role.checkoutOnly?.sandboxed) {
    return checkoutOnlyCommand(command, shell, role.confinement, role.checkoutOnly)
  }
  if (role.confinement && role.sandboxed) {
    return confinedCommand(command, shell, role.confinement, role.writable)
  }
  return command
}

/** Adapt native sessions using supported tool/shell hooks; native SessionDomain has no environment setter. */
async function pluginSessions(context: PluginContext): Promise<{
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
    event.command = sandboxedRoleCommand(role, event.command, event.shell)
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

/** Native file tools whose path argument reads or searches; a checkout-only role reads only its checkout. */
const READING_FILE_TOOLS = ["read", "grep", "glob"] as const

/** Register the makina verification tool and the role-scoped shell and file-tool wrappers. */
function registerTools(context: PluginContext, registry: EnvironmentRegistry) {
  return context.tool.transform((editor) => {
    editor.namespace(MAKINA_TOOL_NAMESPACE)
    addMakinaTool(editor, verifyToolDefinition())
    editor.update("shell", (tool) => {
      const { execute } = tool
      tool.execute = (input, execution) => {
        if (verificationShellRestricted(execution.sessionID)) {
          throw new Error(
            `factory workers cannot run raw shell; use ${MAKINA_PERMISSIONS.verify} for an approved lightweight check`,
          )
        }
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
          const role = registry.sessions.get(execution.sessionID)
          if (role) {
            await assertCheckoutOnly(role, input, { allowed: [], glob: false })
            if (role.confinement) {
              await assertConfinedWrite(input, role.confinement)
            }
          }
          return execute(input, execution)
        }
      })
    }
    for (const name of READING_FILE_TOOLS) {
      editor.update(name, (tool) => {
        const { execute } = tool
        tool.execute = async (input, execution) => {
          const role = registry.sessions.get(execution.sessionID)
          if (role) {
            await assertCheckoutOnly(role, input, {
              allowed: [toolOutputDirectory(), ...roleReadable(role.variables)],
              glob: name === "glob",
            })
          }
          return execute(input, execution)
        }
      })
    }
  })
}

/**
 * Refuse a checkout-only role's file-tool call whose path, or glob pattern's static directory, lies
 * outside its checkout and the host's `allowed` trees; a call naming no path searches the checkout.
 * A grep pattern is a regular expression over contents, never a path, so only a glob's is judged.
 */
async function assertCheckoutOnly(
  role: RoleEnvironment,
  input: unknown,
  scope: { allowed: readonly string[]; glob: boolean },
): Promise<void> {
  if (!(role.checkoutOnly && isPlainRecord(input))) {
    return
  }
  const { confinement } = role
  if (confinement === undefined) {
    throw new Error(
      refusalOf(
        "a checkout-only role has no recorded checkout, so its file tool call cannot be judged against one",
      ),
    )
  }
  const { checkout } = confinement
  let base = checkout
  const named = input.path ?? input.filePath
  if (typeof named === "string") {
    base = named
  }
  const paths = [base]
  if (scope.glob && typeof input.pattern === "string") {
    // An absolute pattern names its own directory; a relative one, `..` steps included, climbs from the base.
    paths.push(resolvePath(checkout, base, globStaticDirectory(input.pattern)))
  }
  const refusals = await Promise.all(
    paths.map((path) => checkoutOnlyRefusal(path, checkout, confinement, scope.allowed)),
  )
  const refusal = refusals.find((text) => text !== undefined)
  if (refusal !== undefined) {
    throw new Error(refusal)
  }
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
  const refusal = await confinedWriteRefusal(path, confinement.checkout, confinement)
  if (refusal !== undefined) {
    throw new Error(refusal)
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

/**
 * Hold registered sessions' steps in the host's `context` hook, which runs inside
 * the session's execution before any model request. A location anchor no live
 * hold claims (a turn the host resumed after a restart) fails at once, so it
 * never reaches a model either. A factory role's request is bounded by clearing
 * its oldest tool outputs and older reasoning; the stored transcript is never
 * changed.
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
      role.clearedContext ??= new Set()
      clearOldContext(event.messages, role.clearedContext)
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

/** What a checkout-only role's shell hides and keeps writable, and whether the host can sandbox it so. */
async function checkoutOnlyScope(
  confinement: Confinement,
  variables: Record<string, string>,
): Promise<CheckoutOnlyScope> {
  const [sandboxed, scope] = await Promise.all([
    checkoutOnlySandboxAvailable(confinement.checkout),
    // The shell inherits the host's environment under the role's variables, agent sockets included.
    checkoutOnlyShellScope(confinement, { ...processEnvironment, ...variables }),
  ])
  return { sandboxed, ...scope }
}

/** The role-environment members: a role's variables and confinement bound to its checkout, and their clearing. */
function roleEnvironmentMembers(registry: EnvironmentRegistry, owner: symbol) {
  return {
    environment: async (
      input: {
        [SESSION_ID_FIELD]: string
        variables: Record<string, string>
        checkout: string
        checkoutOnly?: boolean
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
        checkoutOnly = await checkoutOnlyScope(confinement, input.variables)
      } else {
        // The shell inherits the host's environment under the role's variables, as checkoutOnlyScope does.
        writable = (
          await roleWritableScope(confinement, { ...processEnvironment, ...input.variables })
        ).scope
      }
      options?.signal?.throwIfAborted()
      registry.sessions.set(input.sessionID, {
        owner,
        variables: { ...input.variables },
        confinement,
        sandboxed,
        checkoutOnly,
        writable,
      })
    },
    clearEnvironment: (input: { [SESSION_ID_FIELD]: string }) => {
      if (registry.sessions.get(input.sessionID)?.owner === owner) {
        registry.sessions.delete(input.sessionID)
        registry.prompts.delete(input.sessionID)
      }
      return Promise.resolve()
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
      return transcriptOf(messages)
    },
  }
}

/**
 * The native session domain with the adapter's capabilities. The neutral and role-environment
 * members are mapped; the other native members pass through unchanged, and `prompt` is
 * asserted, since core forwards attachments solely from this host's own command invocations.
 */
function sessionAdapter(
  context: PluginContext,
  registry: EnvironmentRegistry,
  owner: symbol,
): OpenCodeSessionApi {
  const members = new Map<PropertyKey, unknown>([
    ...Object.entries(neutralSessionMembers(context.session)),
    ...Object.entries(roleEnvironmentMembers(registry, owner)),
  ])
  return new Proxy(context.session, {
    get(target, key) {
      if (key === "ownsCompactedTurn") {
        return (input: { [SESSION_ID_FIELD]: string; [PROMPT_ID_KEY]: string }) => {
          const admission = registry.prompts.get(input.sessionID)
          return (
            registry.sessions.has(input.sessionID) &&
            admission?.observed.size === 1 &&
            admission.observed.has(input.promptID)
          )
        }
      }
      if (key === "foreignAdmission") {
        return foreignAdmission(registry)
      }
      if (key === "holdExecution") {
        return (input: { [SESSION_ID_FIELD]: string }) =>
          holdExecution(registry, owner, input.sessionID)
      }
      if (key === "prompt") {
        return (input: PromptInput, options?: { signal?: AbortSignal }) => {
          if (
            registry.sessions.has(input.sessionID) &&
            registry.prompts.get(input.sessionID)?.requestID !== input.id
          ) {
            registry.prompts.set(input.sessionID, {
              [REQUEST_ID_KEY]: input.id,
              observed: new Set(),
            })
          }
          return target.prompt(input as Parameters<typeof target.prompt>[0], options)
        }
      }
      if (members.has(key)) {
        return members.get(key)
      }
      const value: unknown = Reflect.get(target, key, target)
      if (typeof value === "function") {
        return value.bind(target)
      }
      return value
    },
  }) as unknown as OpenCodeSessionApi
}

/** The host-neutral facts of an OpenCode session record: its bound directory and model reference. */
function sessionInfoOf(sessionId: string, record: unknown): SessionInfo {
  const info: Record<string, unknown> = {}
  if (typeof record === "object" && record !== null) {
    Object.assign(info, record)
  }
  return {
    id: sessionId,
    directory: locationDirectory(info.location) ?? locationDirectory(info.directory),
    model: modelReferenceOf(info.model),
  }
}

/** The directory of an OpenCode session location, in its struct or legacy bare-string form. */
function locationDirectory(location: unknown): string | undefined {
  if (typeof location === "string") {
    return location
  }
  if (typeof location !== "object" || location === null) {
    return undefined
  }
  const { directory } = location as { directory?: unknown }
  if (typeof directory !== "string") {
    return undefined
  }
  return directory
}

/** An OpenCode model record as its `provider/model[#variant]` reference, or undefined when malformed. */
function modelReferenceOf(model: unknown): string | undefined {
  if (typeof model !== "object" || model === null) {
    return undefined
  }
  const { providerID, id, variant } = model as Record<string, unknown>
  if (typeof providerID !== "string" || typeof id !== "string") {
    return undefined
  }
  if (variant !== undefined && typeof variant !== "string") {
    return undefined
  }
  let suffix = ""
  if (variant) {
    suffix = `#${variant}`
  }
  return `${providerID}/${id}${suffix}`
}

/** The OpenCode message rows core's turn readers consume, in order; unrecognised rows are dropped. */
function transcriptOf(messages: unknown): readonly TranscriptMessage[] {
  if (!Array.isArray(messages)) {
    return []
  }
  const transcript: TranscriptMessage[] = []
  for (const raw of messages) {
    const message = transcriptMessageOf(raw)
    if (message) {
      transcript.push(message)
    }
  }
  return transcript
}

function transcriptMessageOf(raw: unknown): TranscriptMessage | undefined {
  if (!isPlainRecord(raw) || typeof raw.id !== "string") {
    return undefined
  }
  const { id, type } = raw
  if (type === "user") {
    return { type, id, text: messageTextOf(raw) }
  }
  if (type === "assistant") {
    return assistantMessageOf(raw, id)
  }
  if (type === "compaction") {
    return compactionMessageOf(raw, id)
  }
  if (type === "idle") {
    return idleMessageOf(raw, id)
  }
  return undefined
}

function assistantMessageOf(raw: Record<string, unknown>, id: string): TranscriptMessage {
  return {
    type: "assistant",
    id,
    text: messageTextOf(raw),
    finish: stringOrUndefined(raw.finish),
    error: raw.error || undefined,
    tokens: tokenTotalsOf(raw.tokens),
  }
}

function compactionMessageOf(raw: Record<string, unknown>, id: string): TranscriptMessage {
  let choice2: "running" | "completed"
  if (raw.status === "completed") {
    choice2 = "completed"
  } else {
    choice2 = "running"
  }
  return {
    type: "compaction",
    id,
    status: choice2,
    tokens: tokenTotalsOf(raw.tokens),
  }
}

/** An idle row is a turn result only when it names one of the turn outcomes. */
function idleMessageOf(raw: Record<string, unknown>, id: string): TranscriptMessage | undefined {
  const outcome = TURN_OUTCOMES.find((candidate) => candidate === raw.outcome)
  if (outcome === undefined) {
    return undefined
  }
  return { type: "idle", id, outcome, error: raw.error || undefined }
}

function stringOrUndefined(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value
  }
  return undefined
}

/** A message's text: its `text` field, else its text parts joined by newlines. */
function messageTextOf(raw: Record<string, unknown>): string {
  if (typeof raw.text === "string") {
    return raw.text
  }
  const texts: string[] = []
  if (Array.isArray(raw.content)) {
    for (const part of raw.content) {
      if (isPlainRecord(part) && part.type === "text" && typeof part.text === "string") {
        texts.push(part.text)
      }
    }
  }
  return texts.join("\n")
}

/** A message's OpenCode token usage as host-neutral totals, or undefined when it reports none. */
function tokenTotalsOf(usage: unknown): TokenTotals | undefined {
  if (!isPlainRecord(usage)) {
    return undefined
  }
  return {
    input: counter(usage.input),
    output: counter(usage.output),
    reasoning: counter(usage.reasoning),
    cacheRead: cacheCounter(usage.cache, "read"),
    cacheWrite: cacheCounter(usage.cache, "write"),
  }
}

function cacheCounter(cache: unknown, key: "read" | "write"): number {
  if (!isPlainRecord(cache)) {
    return 0
  }
  return counter(cache[key])
}

/** A usage counter the host reported: only a finite non-negative number counts, rounded to whole tokens. */
function counter(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0
  }
  return Math.round(value)
}

export { addMakinaTool, neutralSessionMembers, pluginSessions }
