/**
 * Environment of a role's Claude Code process: the host environment minus every Claude Code session
 * variable and the API key (so the role uses the user's login) and minus the variables the settings name
 * for a service's token or account, overlaid by the role's own variables. The same environment, sealed in
 * the role's rules file, is the whole environment of the role's sandboxed shell.
 * A role's variables may never reintroduce a scrubbed name or replace a spawner variable.
 */

import { asRefusal } from "@makina/core/errorMessage.ts"
import type { HostEnvironment } from "@makina/core/hostEnvironment.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import { withoutServiceSecrets } from "@makina/core/serviceSecrets.ts"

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

/** A variable name a shell can be given: not empty, and free of the `=` and NUL an environment entry cannot hold. */
const ENVIRONMENT_NAME_PATTERN = /^[^=\0]+$/u
/** The NUL no environment value can hold. */
const NUL_CHARACTER = "\0"
const ROLE_ENVIRONMENT_REFUSAL = "role environment must map variable names to text values"

function isScrubbedName(name: string): boolean {
  return SCRUBBED_NAMES.has(name) || name.startsWith(SCRUBBED_PREFIX)
}

/**
 * The host environment without scrubbed names, without the variables the settings name for a service's token or
 * account, and without unset values.
 */
function scrubbedEnvironment(host: HostEnvironment): Record<string, string> {
  const environment: Record<string, string> = {}
  for (const [name, value] of Object.entries(withoutServiceSecrets(host))) {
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

/** Validates a rules file's environment: every entry a name and a text value a shell can be given. */
function parseRoleEnvironment(value: unknown): Record<string, string> {
  if (!isPlainRecord(value)) {
    throw new Error(asRefusal(ROLE_ENVIRONMENT_REFUSAL))
  }
  const environment: Record<string, string> = {}
  for (const [name, text] of Object.entries(value)) {
    if (
      !ENVIRONMENT_NAME_PATTERN.test(name) ||
      typeof text !== "string" ||
      text.includes(NUL_CHARACTER)
    ) {
      throw new Error(asRefusal(ROLE_ENVIRONMENT_REFUSAL))
    }
    environment[name] = text
  }
  return environment
}

export {
  isScrubbedName,
  parseRoleEnvironment,
  ROLE_RULES_DIGEST_VARIABLE,
  ROLE_RULES_VARIABLE,
  roleEnvironment,
  SCRUBBED_NAMES,
  SCRUBBED_PREFIX,
  scrubbedEnvironment,
}
