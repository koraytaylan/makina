/**
 * The claude command line of one role process: its headless stream-json flags, the tool and permission rules it carries, and the session flag of a launch.
 */

import type { RoleFlags, RoleSpec } from "./roleContract.ts"
import { ROLE_TOOL_GUIDANCE } from "./roleRules.ts"
import { ROLE_PERMISSION_MODE } from "./roleSession.ts"
import { ROLE_SHELL_GUIDANCE } from "./roleShellJobs.ts"

/** The only settings sources a role process loads: the user's own, never the writable checkout's project or local files. */
const ROLE_SETTING_SOURCES = "user"

/** The claude command line for one role; the MCP config travels as a private file, never in argv. */
function roleArguments(
  spec: RoleSpec,
  flags: RoleFlags,
  mcpConfigPath: string,
  resuming: boolean,
): string[] {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    spec.pin.model,
    "--effort",
    spec.pin.effort,
    "--permission-mode",
    ROLE_PERMISSION_MODE,
    "--append-system-prompt",
    `${ROLE_SHELL_GUIDANCE}\n\n${ROLE_TOOL_GUIDANCE}`,
  ]
  if (flags.allowedTools.length > 0) {
    args.push(`--allowedTools=${flags.allowedTools.join(",")}`)
  }
  if (flags.disallowedTools.length > 0) {
    args.push(`--disallowedTools=${flags.disallowedTools.join(",")}`)
  }
  // Skills and commands are the user's, not the role's, and auto memory is never read into a role.
  // Project and local settings live in the role's own writable checkout, so only user settings load.
  args.push(
    "--disable-slash-commands",
    "--setting-sources",
    ROLE_SETTING_SOURCES,
    "--settings",
    JSON.stringify(flags.settings),
    "--strict-mcp-config",
    "--mcp-config",
    mcpConfigPath,
    resumeFlagOf(resuming),
    spec.sessionId,
  )
  return args
}

/** The session flag of a launch: a resumed session names its transcript, a new one names its id. */
function resumeFlagOf(resuming: boolean): string {
  if (resuming) {
    return "--resume"
  }
  return "--session-id"
}

export { ROLE_SETTING_SOURCES, roleArguments }
