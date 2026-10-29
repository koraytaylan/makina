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
import { MAKINA_PERMISSION_PREFIX, MAKINA_PERMISSIONS } from "../permissions.ts"
import type { MakinaCommand, MakinaHost, MakinaTool } from "../plugin.ts"
import type { SessionApi } from "../sessions.ts"
import { verifyToolDefinition } from "../verifyTool.ts"
import { createCommandRegistry } from "./commandRegistry.ts"
import { assertUniqueNames, type ClaudeEngineConfig, type ClaudeHostParts } from "./contract.ts"

/** Effort levels a Claude Code `--effort` flag accepts. */
const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const
type ClaudeEffortLevel = (typeof CLAUDE_EFFORT_LEVELS)[number]

/** Longest `<model>#<effort>` reference the grammar accepts or echoes in a refusal. */
const CLAUDE_MODEL_REFERENCE_MAX_CHARS = 96

/** Claude model aliases and full ids, with the optional one-million-token context suffix. */
const CLAUDE_MODEL_PATTERN = /^(?:claude-[a-z0-9.-]+|opus|sonnet|haiku|fable)(?:\[1m\])?$/u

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

/** The refusal error of a session method the engine cannot serve yet, naming the method. */
function refusedSessionError(method: string): Error {
  return new Error(
    asRefusal(
      `the Claude Code engine cannot ${method} sessions yet; role sessions are not available in this engine`,
    ),
  )
}

/** Refuses a session method the engine cannot serve yet, so no caller resolves silently. */
function refusedSessionMethod(method: string): Promise<never> {
  return Promise.reject(refusedSessionError(method))
}

/**
 * The session adapter of this engine. Only the lookup of its own session's
 * location works, which session-bound tool calls read. Every other method
 * refuses with its name, so the engine cannot drive a role session yet.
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
      throw refusedSessionError("ownsCompactedTurn")
    },
    foreignAdmission: () => {
      throw refusedSessionError("foreignAdmission")
    },
  }
}

/** Refuses a tool set that repeats a name or is not keyed by its MAKINA_PERMISSIONS entry. */
function validateTools(
  tools: readonly MakinaTool[],
  installed: ReadonlyMap<string, MakinaTool>,
): void {
  const permissions: ReadonlySet<string> = new Set(Object.values(MAKINA_PERMISSIONS))
  assertUniqueNames(
    "tool",
    new Set(installed.keys()),
    tools.map((tool) => tool.name),
  )
  for (const tool of tools) {
    const keyed =
      tool.permission === undefined ||
      (permissions.has(tool.permission) &&
        tool.permission === `${MAKINA_PERMISSION_PREFIX}${tool.name}`)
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

/** The tools and commands one engine instance has installed, and the rules that install them. */
interface EngineInstallations {
  /** Installed tools by name; the MCP server serves exactly these. */
  readonly tools: ReadonlyMap<string, MakinaTool>
  readonly commands: ReturnType<typeof createCommandRegistry>
  /** Installs a validated batch; the returned function uninstalls it. */
  readonly install: (batch: readonly MakinaTool[]) => () => void
  /** Registers commands; refused until a tool is installed, since the core registers tools first. */
  readonly registerCommands: (definitions: readonly MakinaCommand[]) => void
}

/** Creates one engine instance's installed-tool map and command registry with their install rules. */
function createEngineInstallations(): EngineInstallations {
  const tools = new Map<string, MakinaTool>()
  const commands = createCommandRegistry()
  return {
    tools,
    commands,
    install: (batch) => {
      validateTools(batch, tools)
      for (const tool of batch) {
        tools.set(tool.name, tool)
      }
      return () => {
        for (const tool of batch) {
          tools.delete(tool.name)
        }
      }
    },
    registerCommands: (definitions) => {
      if (tools.size === 0) {
        throw new Error("commands registered before tools; the core registers tools first")
      }
      commands.register(definitions)
    },
  }
}

/**
 * Builds the host parts that startMakina consumes for one Claude Code session over the given
 * installations. Tools must register before commands; the engine appends `makina_verify`, which the
 * OpenCode adapter registers outside the core's tool list. The MCP server serves exactly the tools
 * this host installed, so the two share one registry. Lifecycle tests pass their own `sessions` and
 * otherwise get the same registration rules as production.
 */
function engineHostParts(
  config: ClaudeEngineConfig,
  installations: EngineInstallations,
  sessions?: MakinaHost["sessions"],
): ClaudeHostParts {
  const directory = engineDirectory(config.projectDir)
  const host: MakinaHost = {
    sessions: sessions ?? {
      api: claudeSessionApi(config, directory),
      dispose: () => Promise.resolve(),
    },
    directory,
    // Until role sessions exist, startup must not adopt or resume a run it cannot drive.
    resumesSavedRuns: false,
    // The model calls plugin tools directly over MCP, with no Code Mode wrapper.
    toolCalling: "direct",
    modelExists: claudeModelLookup,
    registerTools: (tools) =>
      new Promise((resolve) => {
        const uninstall = installations.install([...tools, verifyToolDefinition()])
        resolve({
          dispose: () => {
            uninstall()
            return Promise.resolve()
          },
        })
      }),
    registerCommands: (definitions) =>
      new Promise<void>((resolve) => {
        installations.registerCommands(definitions)
        resolve()
      }),
  }
  return {
    host,
    tools: () => [...installations.tools.values()],
    commands: installations.commands,
  }
}

/** Creates the production host parts for one Claude Code session, with a fresh installation set. */
function createClaudeHost(config: ClaudeEngineConfig): ClaudeHostParts {
  return engineHostParts(config, createEngineInstallations())
}

export {
  CLAUDE_MODEL_REFERENCE_MAX_CHARS,
  claudeModelRefusal,
  createClaudeHost,
  createEngineInstallations,
  engineHostParts,
  parseClaudeModelReference,
}
