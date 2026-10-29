/**
 * The Claude Code command line of one role: the PreToolUse hook settings that register the
 * enforcement hook, the loopback MCP config, and the flags assembled from a role's rules.
 */

import process from "node:process"
import { fileURLToPath } from "node:url"
import { asRefusal } from "../errorMessage.ts"
import { MAKINA_TOOL_NAMESPACE } from "../permissions.ts"
import { shellQuote } from "../roleConfinement.ts"
import { BEARER_SCHEME, LOOPBACK_HOST, ROLE_SESSION_HEADER } from "./bridgeProtocol.ts"
import type { RoleFlags, RoleSpec } from "./roleContract.ts"
import { parseRoleRulesFile, permittedTools } from "./roleRules.ts"

/** The name the role's HTTP MCP server is configured under; its tools are `mcp__<name>__<tool>`. */
const ROLE_MCP_SERVER = MAKINA_TOOL_NAMESPACE.name

/**
 * Seconds Claude Code waits for one PreToolUse hook run. A timed-out or crashed hook would
 * otherwise let the call through, so the hook is registered with `onFailure: "block"`.
 */
const HOOK_TIMEOUT_SECONDS = 30
const HOOK_PROGRAM = fileURLToPath(new URL("./roleHook.ts", import.meta.url))
const HOOK_EVENT = "PreToolUse"
/** The hook setting that makes a crashed, unreadable or timed-out run block the call (Claude Code 2.1.295 or later). */
const HOOK_FAILURE_BLOCKS = "block"
/** The setting that refuses cross-session messages to a role, so an idle role never starts a turn. */
const CROSS_SESSION_INBOUND = "refuse"
const AUTHORIZATION_HEADER = "Authorization"

function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === "http:" && url.hostname === LOOPBACK_HOST
  } catch {
    return false
  }
}

/** The PreToolUse command hook settings: one hook for every tool, run by this process's Bun. */
function hookSettings(): Record<string, unknown> {
  const command = `${shellQuote(process.execPath)} ${shellQuote(HOOK_PROGRAM)}`
  return {
    // A host message sent to a role must not wake it into an unsolicited turn.
    crossSessionInbound: CROSS_SESSION_INBOUND,
    hooks: {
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
    },
  }
}

/**
 * The claude command line parts for one role. Validates the spec first and throws a refusal for any
 * field the enforcement cannot honour, so a role never starts with rules it cannot apply.
 */
function roleFlags(spec: RoleSpec): RoleFlags {
  if (!isLoopbackUrl(spec.bridge.url) || spec.bridge.token.length === 0) {
    throw new Error(asRefusal(`role ${spec.title} needs a loopback bridge URL and a bearer token`))
  }
  const rulesFile = parseRoleRulesFile({
    rules: spec.rules,
    confinement: spec.confinement ?? null,
    protectedPaths: spec.maskPaths,
  })
  const { allowed, disallowed } = permittedTools(rulesFile.rules)
  return {
    allowedTools: allowed,
    disallowedTools: disallowed,
    settings: hookSettings(),
    rulesFile: { ...rulesFile },
    mcpConfig: {
      mcpServers: {
        [ROLE_MCP_SERVER]: {
          type: "http",
          url: spec.bridge.url,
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
  AUTHORIZATION_HEADER,
  CROSS_SESSION_INBOUND,
  HOOK_EVENT,
  HOOK_FAILURE_BLOCKS,
  HOOK_TIMEOUT_SECONDS,
  roleFlags,
}
