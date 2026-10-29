/**
 * Binds the host-neutral core (`startMakina`) to the Claude Code engine: the
 * session directory, the `<model>#<effort>` model grammar, the tool and command
 * registrations the MCP server serves, and the session adapter that drives role
 * sessions through their processes and the bridge.
 */

import { isAbsolute } from "node:path"
import { asRefusal } from "../errorMessage.ts"
import type { ReadinessModelLookup } from "../feasibility.ts"
import { MAKINA_PERMISSION_PREFIX, MAKINA_PERMISSIONS } from "../permissions.ts"
import type { MakinaCommand, MakinaHost, MakinaTool } from "../plugin.ts"
import type { ModelGrammar } from "../sessionShapes.ts"
import { verifyToolDefinition } from "../verifyTool.ts"
import { createCommandRegistry } from "./commandRegistry.ts"
import {
  assertUniqueNames,
  type ClaudeEngineConfig,
  type ClaudeHostParts,
  type CommandRegistry,
} from "./contract.ts"
import { MAX_CONCURRENT_ROLE_PROCESSES } from "./roleProcesses.ts"
import {
  claudeModelRefusal,
  createClaudeSessionApi,
  parseClaudeModelReference,
} from "./sessionApi.ts"

/**
 * The Claude Code `<model>#<effort>` grammar, checked locally: it never calls a
 * catalog and never selects a substitute, and a malformed reference is refused
 * with the Claude wording.
 */
const claudeModelGrammar: ModelGrammar = {
  accepts: (reference) => parseClaudeModelReference(reference) !== undefined,
  invalid: (_role, value) => claudeModelRefusal(value),
  unavailable: (role, value) =>
    asRefusal(`${role} model ${value} is not available to Claude Code roles`),
}

/** Readiness lookup over the Claude grammar; a malformed reference rejects, never resolves false. */
const claudeModelLookup: ReadinessModelLookup = (model) => {
  if (!claudeModelGrammar.accepts(model)) {
    return Promise.reject(new Error(claudeModelGrammar.invalid("role", model)))
  }
  return Promise.resolve(true)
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
  readonly commands: CommandRegistry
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
 * this host installed, so the two share one registry.
 */
function engineHostParts(
  config: ClaudeEngineConfig,
  installations: EngineInstallations,
): ClaudeHostParts {
  const directory = engineDirectory(config.projectDir)
  const host: MakinaHost = {
    sessions: createClaudeSessionApi({ sessionId: config.sessionId, projectDir: directory }),
    directory,
    // The model calls plugin tools directly over MCP, with no Code Mode wrapper.
    toolCalling: "direct",
    // Adoption needs a role driver, which startClaudeServer supplies; a host alone adopts nothing.
    resumesSavedRuns: false,
    // Each role runs as a subagent process; config refuses a concurrency the host cannot start.
    concurrencyCeiling: MAX_CONCURRENT_ROLE_PROCESSES,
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

export { createClaudeHost, createEngineInstallations, engineHostParts }
