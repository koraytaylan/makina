/**
 * Binds the host-neutral core (`startMakina`) to the Claude Code engine: the
 * session directory, the `<model>#<effort>` model grammar, the tool and command
 * registrations the MCP server serves, and the session methods that only role
 * sessions provide. Until those arrive, every other session method refuses.
 */

import { isAbsolute } from "node:path"
import { asRefusal } from "../errorMessage.ts"
import { excerpt } from "../excerpt.ts"
import type { ReadinessModelLookup } from "../feasibility.ts"
import { MAKINA_PERMISSIONS, MAKINA_TOOL_NAMESPACE } from "../permissions.ts"
import type { MakinaHost, MakinaTool } from "../plugin.ts"
import type { SessionApi } from "../sessions.ts"
import { verifyToolDefinition } from "../verifyTool.ts"
import { createCommandRegistry } from "./commandRegistry.ts"
import type { ClaudeEngineConfig, CommandRegistry, CreateClaudeHost } from "./contract.ts"

/** Effort levels a Claude Code `--effort` flag accepts. */
const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const
type ClaudeEffortLevel = (typeof CLAUDE_EFFORT_LEVELS)[number]

/** Longest `<model>#<effort>` reference the grammar accepts or echoes in a refusal. */
const CLAUDE_MODEL_REFERENCE_MAX_CHARS = 96

/** Claude model aliases and full ids, with the optional one-million-token context suffix. */
const CLAUDE_MODEL_PATTERN = /^(?:claude-[a-z0-9.-]+|opus|sonnet|haiku)(?:\[1m\])?$/u

function isEffortLevel(value: string): value is ClaudeEffortLevel {
  return (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(value)
}

/** Parts of a `<model>#<effort>` reference, or undefined when the grammar rejects it. */
function parseClaudeModelReference(
  value: string,
): { readonly model: string; readonly effort: ClaudeEffortLevel } | undefined {
  if (value.length > CLAUDE_MODEL_REFERENCE_MAX_CHARS) {
    return undefined
  }
  const parts = value.split("#")
  if (parts.length !== 2) {
    return undefined
  }
  const [model = "", effort = ""] = parts
  if (!(CLAUDE_MODEL_PATTERN.test(model) && isEffortLevel(effort))) {
    return undefined
  }
  return { model, effort }
}

/** The refusal for a model reference outside the `<model>#<effort>` grammar, naming Claude. */
function claudeModelRefusal(value: string): string {
  const shown = excerpt(value, CLAUDE_MODEL_REFERENCE_MAX_CHARS)
  return asRefusal(
    `"${shown}" is not a Claude Code model reference; write it as <model>#<effort>, for example sonnet#high, with effort low, medium, high, xhigh or max`,
  )
}

/**
 * Local grammar check, so it never calls a catalog and never selects a
 * substitute. A malformed reference rejects with the Claude refusal rather
 * than resolving `false`, which the core would report with OpenCode catalog wording.
 */
const claudeModelLookup: ReadinessModelLookup = (model) => {
  if (parseClaudeModelReference(model) === undefined) {
    return Promise.reject(new Error(claudeModelRefusal(model)))
  }
  return Promise.resolve(true)
}

/** Refuses a session method the engine cannot serve yet, so no caller resolves silently. */
function refusedSessionMethod(method: string): Promise<never> {
  return Promise.reject(
    new Error(
      asRefusal(
        `the Claude Code engine cannot ${method} sessions yet; role sessions are not available in this engine`,
      ),
    ),
  )
}

/**
 * The session adapter of this engine. Only the lookup of its own session's
 * location works: startup auto-resume reads it to decide whether this instance
 * hosts a saved run. Every other method refuses with its name.
 */
function claudeSessionApi(config: ClaudeEngineConfig, directory: string): SessionApi {
  return {
    get: ({ sessionID }) => {
      if (sessionID !== config.sessionId) {
        return Promise.reject(new Error(asRefusal("session is not this Claude Code session")))
      }
      return Promise.resolve({ id: sessionID, location: { directory } })
    },
    create: () => refusedSessionMethod("create"),
    remove: () => refusedSessionMethod("remove"),
    prompt: () => refusedSessionMethod("prompt"),
    wait: () => refusedSessionMethod("wait"),
    context: () => refusedSessionMethod("context"),
    update: () => refusedSessionMethod("update"),
    move: () => refusedSessionMethod("move"),
    environment: () => refusedSessionMethod("environment"),
    clearEnvironment: () => refusedSessionMethod("clearEnvironment"),
    synthetic: () => refusedSessionMethod("synthetic"),
    interrupt: () => refusedSessionMethod("interrupt"),
    ownsCompactedTurn: () => {
      throw new Error(asRefusal("the Claude Code engine cannot ownsCompactedTurn sessions yet"))
    },
    foreignAdmission: () => {
      throw new Error(asRefusal("the Claude Code engine cannot foreignAdmission sessions yet"))
    },
  }
}

/** Refuses a tool set that repeats a name or is not keyed by its MAKINA_PERMISSIONS entry. */
function validateTools(
  tools: readonly MakinaTool[],
  installed: ReadonlyMap<string, MakinaTool>,
): void {
  const permissions: ReadonlySet<string> = new Set(Object.values(MAKINA_PERMISSIONS))
  const names = new Set<string>(installed.keys())
  for (const tool of tools) {
    if (names.has(tool.name)) {
      throw new Error(`tool ${tool.name} is already registered`)
    }
    names.add(tool.name)
    const keyed =
      tool.permission === undefined ||
      (permissions.has(tool.permission) &&
        tool.permission === `${MAKINA_TOOL_NAMESPACE.name}_${tool.name}`)
    if (!keyed) {
      throw new Error(`tool ${tool.name} is not keyed by its MAKINA_PERMISSIONS entry`)
    }
  }
}

/** The directory of an engine instance must be absolute; a relative path could resolve against the server's cwd. */
function engineDirectory(projectDir: string): string {
  if (!isAbsolute(projectDir)) {
    throw new Error("CLAUDE_PROJECT_DIR must be an absolute directory path")
  }
  return projectDir
}

/**
 * Builds the engine's host and the registries behind it. Tools must register
 * before commands; the engine appends `makina_verify`, which the OpenCode
 * adapter registers outside the core's tool list.
 */
function openClaudeHost(config: ClaudeEngineConfig): ClaudeHostParts {
  const directory = engineDirectory(config.projectDir)
  const installed = new Map<string, MakinaTool>()
  const commands = createCommandRegistry()
  const host: MakinaHost = {
    sessions: { api: claudeSessionApi(config, directory), dispose: () => Promise.resolve() },
    directory,
    modelExists: claudeModelLookup,
    registerTools: (tools) =>
      new Promise((resolve) => {
        const batch = [...tools, verifyToolDefinition()]
        validateTools(batch, installed)
        for (const tool of batch) {
          installed.set(tool.name, tool)
        }
        resolve({
          dispose: () => {
            for (const tool of batch) {
              installed.delete(tool.name)
            }
            return Promise.resolve()
          },
        })
      }),
    registerCommands: (definitions) =>
      new Promise<void>((resolve) => {
        if (installed.size === 0) {
          throw new Error("commands registered before tools; the core registers tools first")
        }
        commands.register(definitions)
        resolve()
      }),
  }
  return { host, tools: () => [...installed.values()], commands }
}

/** The host plus the state the MCP server reads from it. */
export interface ClaudeHostParts {
  /** The core's view of this engine, passed to startMakina. */
  readonly host: MakinaHost
  /** Tools installed through registerTools, in registration order. */
  readonly tools: () => readonly MakinaTool[]
  /** Commands the core registered, held for Phase 4 and listed by host_status. */
  readonly commands: CommandRegistry
}

export { openClaudeHost }

/** Creates the MakinaHost that startMakina consumes for one Claude Code session. */
export const createClaudeHost: CreateClaudeHost = (config) => openClaudeHost(config).host

export { CLAUDE_MODEL_REFERENCE_MAX_CHARS, claudeModelRefusal, parseClaudeModelReference }
