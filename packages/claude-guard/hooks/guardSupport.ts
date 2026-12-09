/**
 * The pure half of the guard plugin, and the one spelling of what the guard and the engine share: where a role's
 * state lies, how a spawn names its role and what a role record holds. Claude Code refuses a hooks module, or any
 * import of one, outside its plugin's folder, so this module imports nothing and the engine imports it from here.
 * The state home and the prefix of the mod's bridge tools are the two spellings the guard cannot share: the engine
 * builds them from its core and its wire, which the guard may not import. A test holds each of the two together.
 */

/** The name prefix of every agent type a role runs as: the mod's plugin name and the separator Claude Code joins it with. */
const ROLE_AGENT_TYPE_PREFIX = "makina:"
/** The bridge tools of the mod, which only the mod calls: the plugin's MCP prefix and the wire's tool stem. */
const MOD_BRIDGE_TOOL_PREFIX = "mcp__plugin_makina_makina__host_"
/** The plugin whose bridge calls the guard clears: the guard's companion. */
const MOD_PLUGIN_NAME = "makina"

/** Directory under the state home whose per-role subdirectories hold each role's private state. */
const ROLE_STATE_DIRECTORY = "claude-roles"
/** Directory under the role state root holding one binding file per role agent. */
const AGENT_BINDINGS_DIRECTORY = "by-agent"
/** A role's record: the checkout it is placed in, and its pinned model and effort. */
const ROLE_RECORD_FILE = "role.json"
/** Directory in a role's state directory holding one record per compaction its agent ran. */
const ROLE_COMPACTIONS_DIRECTORY = "compactions"

/** Makina's directory under the XDG state home, and that home's default under the home directory. */
const STATE_HOME_DIRECTORY = "makina"
const STATE_HOME_DEFAULT = ".local/state"

const RECORD_KEYS = ["checkout", "effort", "model"] as const

/** A role id: the RFC 4122 v4 UUID the engine generates, in lower case. */
const ROLE_ID_TEXT = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
const ROLE_ID_PATTERN = new RegExp(`^${ROLE_ID_TEXT}$`, "u")
/** A spawn's description: the role's title, then its id in brackets, at the very end of the text. */
const SPAWN_DESCRIPTION_PATTERN = new RegExp(` \\[(${ROLE_ID_TEXT})\\]$`, "u")

/** An agent id the host writes: no separator or dot can leave the bindings directory. */
const AGENT_ID_TEXT = "[A-Za-z0-9_-]{1,128}"
const AGENT_ID_PATTERN = new RegExp(`^${AGENT_ID_TEXT}$`, "u")
/** The envelope of a subagent's hand-back to the main session, anchored at the start of the prompt. */
const HANDBACK_ENVELOPE_PATTERN = new RegExp(`^<agent-message from="(${AGENT_ID_TEXT})">\n`, "u")
/** The envelope of a subagent's task notification, anchored at the start of the prompt. */
const NOTIFICATION_ENVELOPE_PATTERN = new RegExp(
  `^<task-notification>\n<task-id>(${AGENT_ID_TEXT})</task-id>\n`,
  "u",
)

/** A role's record as the engine writes it and the guard reads it. */
interface RoleAgentRecord {
  readonly checkout: string
  readonly model: string
  readonly effort: string
}

/** The spawn description of a role agent, which is also what the host's task list shows. */
function roleSpawnDescription(title: string, roleId: string): string {
  return `${title} [${roleId}]`
}

/** The role a spawn's description names, or undefined when it names none. */
function roleIdOfDescription(description: string): string | undefined {
  return SPAWN_DESCRIPTION_PATTERN.exec(description)?.[1]
}

/** Whether an agent type is one a role runs as. */
function isRoleAgentType(type: string): boolean {
  return type.startsWith(ROLE_AGENT_TYPE_PREFIX)
}

/** Whether a tool name is one of the mod's bridge tools. */
function isModBridgeTool(tool: string): boolean {
  return tool.startsWith(MOD_BRIDGE_TOOL_PREFIX)
}

/**
 * The role state root under the environment's state home, or undefined when neither variable names one. An unset,
 * empty or relative `XDG_STATE_HOME` gives way to the home's default, as the engine's own lookup counts it.
 */
function guardStateRoot(
  xdgStateHome: string | undefined,
  home: string | undefined,
): string | undefined {
  if (xdgStateHome?.startsWith("/")) {
    return `${xdgStateHome}/${STATE_HOME_DIRECTORY}/${ROLE_STATE_DIRECTORY}`
  }
  if (home) {
    return `${home}/${STATE_HOME_DEFAULT}/${STATE_HOME_DIRECTORY}/${ROLE_STATE_DIRECTORY}`
  }
  return undefined
}

/** The JSON object in `text`, or undefined for anything else. */
function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>
    }
  } catch {
    return undefined
  }
  return undefined
}

/** A role record's text as its fields, or undefined when it holds anything but exactly them. */
function parseRoleAgentRecord(text: string): RoleAgentRecord | undefined {
  const record = jsonObject(text)
  if (
    record === undefined ||
    Object.keys(record).length !== RECORD_KEYS.length ||
    !RECORD_KEYS.every((key) => Object.hasOwn(record, key))
  ) {
    return undefined
  }
  const { checkout, model, effort } = record
  if (
    typeof checkout !== "string" ||
    !checkout.startsWith("/") ||
    typeof model !== "string" ||
    typeof effort !== "string"
  ) {
    return undefined
  }
  return { checkout, model, effort }
}

/** The role id a binding file's text names, or undefined when it names none. */
function boundRoleId(text: string): string | undefined {
  const roleId = jsonObject(text)?.roleId
  if (typeof roleId === "string" && ROLE_ID_PATTERN.test(roleId)) {
    return roleId
  }
  return undefined
}

/**
 * The agent a host-made prompt reports on, read from its fixed envelope and only for the two origins the host stamps
 * on such a prompt: a hand-back (`peer`) or a task notification. A person's prompt names no agent, whatever it says.
 */
function announcedAgentId(origin: string, text: string): string | undefined {
  if (origin === "peer") {
    return HANDBACK_ENVELOPE_PATTERN.exec(text)?.[1]
  }
  if (origin === "task-notification") {
    return NOTIFICATION_ENVELOPE_PATTERN.exec(text)?.[1]
  }
  return undefined
}

export type { RoleAgentRecord }
export {
  AGENT_BINDINGS_DIRECTORY,
  AGENT_ID_PATTERN,
  announcedAgentId,
  boundRoleId,
  guardStateRoot,
  isModBridgeTool,
  isRoleAgentType,
  MOD_PLUGIN_NAME,
  parseRoleAgentRecord,
  ROLE_AGENT_TYPE_PREFIX,
  ROLE_COMPACTIONS_DIRECTORY,
  ROLE_ID_PATTERN,
  ROLE_RECORD_FILE,
  ROLE_STATE_DIRECTORY,
  roleIdOfDescription,
  roleSpawnDescription,
}
