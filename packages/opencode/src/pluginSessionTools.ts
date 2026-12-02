import { resolve as resolvePath } from "node:path"
import { checkoutSnapshot } from "@makina/core/checkoutSnapshot.ts"
import { refusalOf } from "@makina/core/errorMessage.ts"
import { MAKINA_PERMISSIONS, MAKINA_TOOL_NAMESPACE } from "@makina/core/permissions.ts"
import type { MakinaTool } from "@makina/core/pluginContract.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import {
  checkoutOnlyRefusal,
  globStaticDirectory,
  roleReadable,
} from "@makina/core/roleCheckoutOnly.ts"
import {
  type Confinement,
  checkoutOnlyCommand,
  confinedCommand,
  confinedWriteRefusal,
  confinementRefusal,
} from "@makina/core/roleConfinement.ts"
import { verificationShellRestricted } from "@makina/core/verification.ts"
import { verifyToolDefinition } from "@makina/core/verifyTool.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { ToolEditor } from "@opencode/plugin/promise/tool"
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

export { addMakinaTool, registerTools, sandboxedRoleCommand }
