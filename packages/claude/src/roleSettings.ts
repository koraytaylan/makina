/**
 * The Claude Code command line of one role: the role's `--settings` (the PreToolUse enforcement
 * hook, no cross-session wake-ups and an empty plugin folder list), the loopback MCP config, and
 * the flags assembled from a role's rules.
 */

import process from "node:process"
import { fileURLToPath } from "node:url"
import { asRefusal, errorMessage } from "@makina/core/errorMessage.ts"
import { shellQuote } from "@makina/core/execution.ts"
import { CLAUDE_CODE_PLUGIN_DIRS_KEY } from "@makina/core/externalKeys.ts"
import { canonicalPathSync } from "@makina/core/fsCanonicalPath.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { MAKINA_MCP_SERVER } from "@makina/core/permissions.ts"
import { inPathTree } from "@makina/core/planPaths.ts"
import { PLUGIN_CODE_ROOT } from "@makina/core/roleCheckoutOnly.ts"
import type { BridgeJson } from "./bridgeProtocol.ts"
import {
  AUTHORIZATION_HEADER,
  BEARER_SCHEME,
  LOOPBACK_HOST,
  ROLE_SESSION_HEADER,
} from "./bridgeProtocol.ts"
import type { RoleFlags, RoleSpec } from "./roleContract.ts"
import { roleEnvironment } from "./roleEnv.ts"
import {
  MAX_RULES_FILE_BYTES,
  parseRoleRulesFile,
  permittedTools,
  type RoleRulesFile,
} from "./roleRules.ts"

/**
 * Seconds Claude Code waits for one PreToolUse hook run. A timed-out or crashed hook would
 * otherwise let the call through, so the hook is registered with `onFailure: "block"`.
 */
const HOOK_TIMEOUT_SECONDS = 30
/** What a role's hook answers when it abstains, as it does for the hand-back tool. */
const HOOK_ABSTAINS = "{}"

/**
 * Claude Code's hard wall-clock limit on one call of a Makina tool, in milliseconds: a week. Its
 * default of 60 seconds would end a task stage, which runs inside one call and is bounded by the
 * host's own stop signals. The plugin manifest states the same value.
 */
const MAKINA_TOOL_CALL_TIMEOUT_MS = 604_800_000
const HOOK_PROGRAM = fileURLToPath(new URL("./roleHook.ts", import.meta.url))
const HOOK_EVENT = "PreToolUse"
/** The hook setting that makes a crashed, unreadable or timed-out run block the call (Claude Code 2.1.295 or later). */
const HOOK_FAILURE_BLOCKS = "block"
/** The setting that refuses cross-session messages to a role, so an idle role never starts a turn. */
const CROSS_SESSION_INBOUND = "refuse"

function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === "http:" && url.hostname === LOOPBACK_HOST
  } catch {
    return false
  }
}

/**
 * A shell command that runs `program` with this process's Bun from the plugin code root, with `args`. The
 * command first enters that root, because Bun reads the bunfig.toml and .env of its working directory, which
 * for a role's hook or guard is the role's writable checkout; a rewritten bunfig would run code before the
 * hook judged the call.
 */
function codeRootBunCommand(program: string, args: readonly string[] = []): string {
  const words = [program, ...args].map(shellQuote).join(" ")
  return `cd ${shellQuote(PLUGIN_CODE_ROOT)} && ${shellQuote(process.execPath)} ${words}`
}

/**
 * A role's `--settings`: the PreToolUse command hook for every tool, run by this process's Bun from the code root,
 * no cross-session wake-ups, and an empty plugin folder list, so no plugin folder of the user's (makina's own
 * deployed snapshot among them) loads into the role.
 */
function roleSettingsContent(): Record<string, unknown> {
  return {
    env: { [CLAUDE_CODE_PLUGIN_DIRS_KEY]: "" },
    // A host message sent to a role must not wake it into an unsolicited turn.
    crossSessionInbound: CROSS_SESSION_INBOUND,
    hooks: enforcementHooks(codeRootBunCommand(HOOK_PROGRAM)),
  }
}

/** The settings `hooks` value that runs `command` as the blocking PreToolUse hook of every tool. */
function enforcementHooks(command: string): Record<string, BridgeJson> {
  return {
    [HOOK_EVENT]: [
      {
        matcher: "*",
        hooks: [
          {
            type: "command",
            command,
            timeout: HOOK_TIMEOUT_SECONDS,
            onFailure: HOOK_FAILURE_BLOCKS,
          },
        ],
      },
    ],
  }
}

/**
 * `path` with every symlink resolved, refusing the role when it cannot be resolved. The spawn cwd is
 * judged this way so a link into the plugin's code cannot pass the guard, and the protected paths are
 * canonical so a bubblewrap mask lands on the real state rather than a link to it.
 */
function canonicalRolePath(spec: Pick<RoleSpec, "title">, label: string, path: string): string {
  try {
    return canonicalPathSync(path)
  } catch (error) {
    throw new Error(
      asRefusal(
        `role ${spec.title} ${label} ${path} could not be resolved: ${errorMessage(error)}`,
      ),
      { cause: error },
    )
  }
}

/**
 * The canonical role state of a role: every mask path its spec names (the state root, the state home and the bridge
 * credential). Each of its files must have every name the start check can see (roleHardLinks.ts).
 */
function protectedStateRolePaths(spec: Omit<RoleSpec, "bridge">): string[] {
  return spec.maskPaths.map((path) => canonicalRolePath(spec, "protected path", path))
}

/**
 * The canonical protected paths of a role: its role state, then the plugin's own code root. These are the trees the
 * role's shell masks, and the trees whose inodes a writable tree must not share (roleHardLinks.ts).
 */
function protectedRolePaths(spec: Omit<RoleSpec, "bridge">): string[] {
  return [
    ...protectedStateRolePaths(spec),
    canonicalRolePath(spec, "plugin code root", PLUGIN_CODE_ROOT),
  ]
}

/**
 * The rules file of one role, validated in full: it throws a refusal for any field the enforcement cannot honour,
 * so a role never starts with rules it cannot apply.
 */
function roleRulesFile(spec: Omit<RoleSpec, "bridge">): RoleRulesFile {
  // A spawn cwd inside the plugin's code would hand the role the hook and its modules: the file tools and the
  // confined shell both reach that tree through the checkout, so such a role never starts. The cwd is judged
  // whether or not the spec is confined, since the process starts there either way.
  const pluginCodeRoot = canonicalRolePath(spec, "plugin code root", PLUGIN_CODE_ROOT)
  if (inPathTree(canonicalRolePath(spec, "checkout", spec.cwd), pluginCodeRoot)) {
    throw new Error(
      asRefusal(`role ${spec.title} checkout ${spec.cwd} is inside the plugin's own code`),
    )
  }
  const rulesFile = parseRoleRulesFile({
    rules: spec.rules,
    confinement: spec.confinement ?? null,
    protectedPaths: protectedRolePaths(spec),
    environment: roleEnvironment(hostEnvironment(), spec.env),
  })
  // The hook reads the rules file whole and refuses a larger one on every call, so a role never starts with one.
  if (Buffer.byteLength(JSON.stringify(rulesFile), "utf8") > MAX_RULES_FILE_BYTES) {
    throw new Error(
      asRefusal(`role ${spec.title} rules exceed ${MAX_RULES_FILE_BYTES} bytes once serialized`),
    )
  }
  return rulesFile
}

/** The claude command line parts for one role; a spec the enforcement cannot honour is refused. */
function roleFlags(spec: RoleSpec): RoleFlags {
  if (!isLoopbackUrl(spec.bridge.url) || spec.bridge.token.length === 0) {
    throw new Error(
      asRefusal(`role ${spec.title} needs a loopback connection URL and a bearer token`),
    )
  }
  const rulesFile = roleRulesFile(spec)
  const { allowed, disallowed } = permittedTools(rulesFile.rules)
  return {
    allowedTools: allowed,
    disallowedTools: disallowed,
    settings: roleSettingsContent(),
    rulesFile: { ...rulesFile },
    mcpConfig: {
      mcpServers: {
        [MAKINA_MCP_SERVER]: {
          type: "http",
          url: spec.bridge.url,
          timeout: MAKINA_TOOL_CALL_TIMEOUT_MS,
          // The bridge requires the session header to name the token's own role, so both travel together.
          headers: {
            [AUTHORIZATION_HEADER]: `${BEARER_SCHEME} ${spec.bridge.token}`,
            [ROLE_SESSION_HEADER]: spec.sessionId,
          },
        },
      },
    },
  }
}

export {
  CROSS_SESSION_INBOUND,
  canonicalRolePath,
  codeRootBunCommand,
  enforcementHooks,
  HOOK_ABSTAINS,
  HOOK_EVENT,
  HOOK_FAILURE_BLOCKS,
  HOOK_PROGRAM,
  HOOK_TIMEOUT_SECONDS,
  MAKINA_TOOL_CALL_TIMEOUT_MS,
  protectedRolePaths,
  protectedStateRolePaths,
  roleFlags,
  roleRulesFile,
}
