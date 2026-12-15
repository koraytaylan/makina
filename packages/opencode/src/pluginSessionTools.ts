import { homedir } from "node:os"
import { isAbsolute, sep } from "node:path"
import { checkoutSnapshot } from "@makina/core/checkoutSnapshot.ts"
import { refusalOf } from "@makina/core/errorMessage.ts"
import { withHostConfigurationFiles } from "@makina/core/hostConfigurationHold.ts"
import { hostConfigurationRefusal } from "@makina/core/hostConfigurationPaths.ts"
import { MAKINA_PERMISSIONS, MAKINA_TOOL_NAMESPACE } from "@makina/core/permissions.ts"
import type { MakinaTool } from "@makina/core/pluginContract.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import {
  checkoutOnlyRefusal,
  globStaticDirectory,
  outsideCheckoutRefusal,
  roleReadable,
} from "@makina/core/roleCheckoutOnly.ts"
import {
  type Confinement,
  checkoutOnlyCommand,
  confinedCommand,
  confinedWriteRefusal,
  confinementRefusal,
  namedPathTargets,
} from "@makina/core/roleConfinement.ts"
import {
  expandBraces,
  expandHomePrefix,
  hasPostWildcardTraversal,
  MAX_GLOB_EXPANSIONS,
} from "@makina/core/roleGlobConfinement.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import {
  ACTIONS_PAST_THE_ROLE_SESSION,
  verificationShellRestricted,
} from "@makina/core/verification.ts"
import { verifyToolDefinition } from "@makina/core/verifyTool.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { ToolEditor } from "@opencode/plugin/promise/tool"
import { patchPaths } from "./patchPaths.ts"
import type { EnvironmentRegistry, RoleEnvironment } from "./pluginSessionRegistry.ts"
import { toolOutputDirectory } from "./pluginSessionRegistry.ts"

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

/**
 * Native file tools whose path argument writes; a confined role may write only inside its checkout, and no
 * host configuration there. The `patch` tool names its paths in its text and is judged by
 * {@link judgeRolePatches}.
 */
const WRITING_FILE_TOOLS = ["edit", "write"] as const

/** Native file tools whose path argument reads or searches; a checkout-only role reads only its checkout. */
const READING_FILE_TOOLS = ["read", "grep", "glob"] as const

/**
 * Native tools no registered role runs, whatever its rules allow, by the id OpenCode registers each under:
 * every action of {@link ACTIONS_PAST_THE_ROLE_SESSION}, and the worktree removal, which the host's process
 * runs in the shared Git directory and which OpenCode offers under the `edit` action, so no rule names it.
 */
const TOOLS_PAST_THE_ROLE_SESSION = [...ACTIONS_PAST_THE_ROLE_SESSION, "opencode_worktree_remove"]

/** The prefix of a path in the home directory, which OpenCode's file tools expand before they resolve it. */
const HOME_PREFIX = "~/"

function trackRoleTool<T>(role: RoleEnvironment, work: () => Promise<T>): Promise<T> {
  role.lastActivityAt = Date.now()
  role.activeTools = (role.activeTools ?? 0) + 1
  return work().finally(() => {
    role.activeTools = Math.max(0, (role.activeTools ?? 1) - 1)
    role.lastActivityAt = Date.now()
  })
}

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
        return trackRoleTool(role, () =>
          confinedShell(role, (excludesFile) => {
            let scoped = role
            if (excludesFile !== undefined) {
              scoped = { ...role, excludesFile }
            }
            return registry.execution.run(scoped, () => execute(foregroundShell(input), execution))
          }),
        )
      }
    })
    for (const name of WRITING_FILE_TOOLS) {
      editor.update(name, (tool) => {
        const { execute } = tool
        tool.execute = (input, execution) => {
          const role = registry.sessions.get(execution.sessionID)
          if (!role) {
            return execute(input, execution)
          }
          return trackRoleTool(role, async () => {
            await assertRoleWrite(role, input)
            return execute(input, execution)
          })
        }
      })
    }
    judgeRolePatches(editor, registry)
    refuseToolsPastTheRoleSession(editor, registry)
    for (const name of READING_FILE_TOOLS) {
      editor.update(name, (tool) => {
        const { execute } = tool
        tool.execute = (input, execution) => {
          const role = registry.sessions.get(execution.sessionID)
          if (!role) {
            return execute(input, execution)
          }
          return trackRoleTool(role, async () => {
            await assertCheckoutOnly(role, input, {
              allowed: [toolOutputDirectory(), ...roleReadable(role.variables)],
              glob: name === "glob",
            })
            return execute(input, execution)
          })
        }
      })
    }
  })
}

/** Judge every path a registered role's `patch` call names as a write, before anything of the patch is applied. */
function judgeRolePatches(editor: ToolEditor, registry: EnvironmentRegistry): void {
  editor.update("patch", (tool) => {
    const { execute } = tool
    tool.execute = (input, execution) => {
      const role = registry.sessions.get(execution.sessionID)
      if (!role) {
        return execute(input, execution)
      }
      return trackRoleTool(role, async () => {
        await forEachSequentially(patchPaths(input), (path) => assertRoleWrite(role, { path }))
        return execute(input, execution)
      })
    }
  })
}

/** Refuse a registered role's call of each tool in {@link TOOLS_PAST_THE_ROLE_SESSION} before the tool runs. */
function refuseToolsPastTheRoleSession(editor: ToolEditor, registry: EnvironmentRegistry): void {
  for (const name of TOOLS_PAST_THE_ROLE_SESSION) {
    editor.update(name, (tool) => {
      const { execute } = tool
      tool.execute = (input, execution) => {
        if (registry.sessions.has(execution.sessionID)) {
          throw new Error(
            refusalOf(
              `a factory role never calls ${name}: it works in its own session and checkout alone, where its sandbox, its environment and its write confinement hold`,
            ),
          )
        }
        return execute(input, execution)
      }
    })
  }
}

/**
 * The path a file tool's call names, as OpenCode resolves it: a bare `~` is the home directory and a
 * `~/` path lies in it, never in the role's checkout. The rest of the path is kept as named, so its
 * judgement reads every `..` both ways. Undefined when the call names no path.
 */
function namedPath(input: Record<string, unknown>): string | undefined {
  const named = input.path ?? input.filePath
  if (typeof named !== "string") {
    return
  }
  if (named === "~") {
    return homedir()
  }
  if (named.startsWith(HOME_PREFIX)) {
    return `${homedir()}${sep}${named.slice(HOME_PREFIX.length)}`
  }
  return named
}

/** Refuse a registered role's file-tool write outside what the role may write: its checkout-only scope, then its write confinement. */
async function assertRoleWrite(role: RoleEnvironment, input: unknown): Promise<void> {
  await assertCheckoutOnly(role, input, { allowed: [], glob: false })
  if (role.confinement) {
    await assertConfinedWrite(input, role.confinement)
  }
}

/** Validates `glob` pattern expansions and pushes all resolved static search directories into `paths`. */
function collectGlobPaths(
  confinement: Confinement,
  pattern: string,
  base: string,
  paths: string[],
): void {
  const expansions = expandBraces(pattern)
  if (expansions === undefined) {
    throw new Error(
      refusalOf(
        `glob pattern ${pattern} is unbalanced or expands past ${MAX_GLOB_EXPANSIONS} patterns`,
      ),
    )
  }
  for (const plain of expansions) {
    if (hasPostWildcardTraversal(plain)) {
      throw new Error(outsideCheckoutRefusal(pattern, confinement))
    }
    // An absolute or `~`-expanded pattern names its own directory; a relative one climbs from the base
    // and is kept as named, so its judgement reads every `..` both ways.
    const directory = globStaticDirectory(expandHomePrefix(plain, sep))
    if (isAbsolute(directory)) {
      paths.push(directory)
    } else {
      paths.push(`${base}${sep}${directory}`)
    }
  }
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
  const base = namedPath(input) ?? checkout
  const paths = [base]
  if (scope.glob && typeof input.pattern === "string") {
    collectGlobPaths(confinement, input.pattern, base, paths)
  }
  const refusals = await Promise.all(
    paths.map((path) => checkoutOnlyRefusal(path, checkout, confinement, scope.allowed)),
  )
  const refusal = refusals.find((text) => text !== undefined)
  if (refusal !== undefined) {
    throw new Error(refusal)
  }
}

/**
 * Refuse a file-tool write whose path lies in the repository outside the role's checkout, or is host
 * configuration inside it (hostConfigurationRefusal): a creation, a change, a removal and a rename onto it alike,
 * judged at each place the system may open the path.
 */
async function assertConfinedWrite(input: unknown, confinement: Confinement): Promise<void> {
  if (!isPlainRecord(input)) {
    return
  }
  const path = namedPath(input)
  if (path === undefined) {
    return
  }
  const { checkout } = confinement
  const refusal =
    (await confinedWriteRefusal(path, checkout, confinement)) ??
    hostConfigurationRefusal(path, await namedPathTargets(path, checkout), checkout)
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
 * Run a role's shell command under the protection its confinement gives: a role the sandbox does not hold is
 * judged by what its command changed outside its checkout, and one it does hold has its host configuration
 * placeholders present for the command's duration (a no-op where Seatbelt names the paths).
 */
function confinedShell<T>(
  role: RoleEnvironment,
  run: (excludesFile?: string) => Promise<T>,
): Promise<T> {
  const { confinement } = role
  if (!confinement) {
    return run()
  }
  if (role.sandboxed) {
    return withHostConfigurationFiles(confinement, run)
  }
  return detectedShell(confinement, () => run())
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

export { addMakinaTool, registerTools, sandboxedRoleCommand }
