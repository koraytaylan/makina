/**
 * Environment of a role's Claude Code process: the host environment minus every Claude Code session
 * variable and the API key (so the role uses the user's login), overlaid by the role's own variables.
 * A role's variables may never reintroduce a scrubbed name or replace a spawner variable.
 */

import { asRefusal } from "../errorMessage.ts"
import type { HostEnvironment } from "../hostEnvironment.ts"

/** Names the role process never inherits: the session marker and the API key. */
const SCRUBBED_NAMES: ReadonlySet<string> = new Set([
  "CLAUDECODE",
  "ANTHROPIC_API_KEY",
  "CDPATH",
  "OLDPWD",
])
/** Every Claude Code variable (`CLAUDE_*`) is scrubbed, so a parent session cannot leak into a role. */
const SCRUBBED_PREFIX = "CLAUDE_"
/** The variable through which the role-enforcement hook reads its rule file. */
const ROLE_RULES_VARIABLE = "MAKINA_ROLE_RULES"
/** The variable carrying the SHA-256 the engine sealed the rule file with; the hook refuses any other file. */
const ROLE_RULES_DIGEST_VARIABLE = "MAKINA_ROLE_RULES_SHA256"

function isScrubbedName(name: string): boolean {
  return SCRUBBED_NAMES.has(name) || name.startsWith(SCRUBBED_PREFIX)
}

/** The host environment without scrubbed names and without unset values. */
function scrubbedEnvironment(host: HostEnvironment): Record<string, string> {
  const environment: Record<string, string> = {}
  for (const [name, value] of Object.entries(host)) {
    if (value !== undefined && !isScrubbedName(name)) {
      environment[name] = value
    }
  }
  return environment
}

/**
 * The complete environment of one role process, or with no `spawnerVariables` that of its shell, which the rules
 * file records. `roleVariables` (executionEnvironment and the PATH overlay) may not name a scrubbed variable or
 * one the spawner sets; a conflict is refused before any process exists.
 */
function roleEnvironment(
  host: HostEnvironment,
  roleVariables: Readonly<Record<string, string>>,
  spawnerVariables: Readonly<Record<string, string>> = {},
): Record<string, string> {
  for (const name of Object.keys(roleVariables)) {
    if (isScrubbedName(name)) {
      throw new Error(
        asRefusal(`role variable ${name} is a Claude Code variable the role environment scrubs`),
      )
    }
    if (Object.hasOwn(spawnerVariables, name)) {
      throw new Error(
        asRefusal(`role variable ${name} is set by the role spawner and may not be overridden`),
      )
    }
  }
  return { ...scrubbedEnvironment(host), ...roleVariables, ...spawnerVariables }
}

export {
  isScrubbedName,
  ROLE_RULES_DIGEST_VARIABLE,
  ROLE_RULES_VARIABLE,
  roleEnvironment,
  SCRUBBED_NAMES,
  SCRUBBED_PREFIX,
  scrubbedEnvironment,
}
