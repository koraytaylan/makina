/**
 * The binding that ties a background role agent to its role. A subagent's PreToolUse hook has no per-process
 * environment to name its rules, so the engine records `<roleStateRoot>/by-agent/<agentId>` once the agent exists,
 * and each hook run finds its role through the `agent_id` Claude Code gives it. The binding names the role and the
 * digest sealing its rules file. An agent with no binding (a foreign or nested one) is refused, and so is a bound
 * agent whose role was stopped or whose engine is gone, so an orphan agent can only finish thinking. Role state
 * lies under the state root, which every role shell masks and every file tool refuses, so no role forges a binding.
 */

import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { asRefusal } from "../errorMessage.ts"
import { readBoundedStateFile } from "../fsBoundedRead.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  pathPresent,
  writeFileAtomic,
} from "../fsPath.ts"
import { parseJsonText } from "../jsonSpans.ts"
import { hasExactKeys, isPlainRecord } from "../record.ts"
import { REPEAT, repeatSequentially } from "../sequential.ts"
import { makinaStateHome } from "../stateHome.ts"
import { ROLE_SESSION_ID_PATTERN } from "./roleContract.ts"
import { ownerIsLive } from "./roleProcessRegistry.ts"
import { stateFiles } from "./roleProcessStateFiles.ts"
import { readStateOwner } from "./roleStateOwner.ts"

/** Directory under the state home whose per-role subdirectories hold each role's private state: its owner, pid and role records, rules file and MCP config. */
const ROLE_STATE_DIRECTORY = "claude-roles"
/** Directory under the role state root holding one binding file per role agent. */
const AGENT_BINDINGS_DIRECTORY = "by-agent"
/** The marker in a role's state directory that refuses all its tools once the role is stopped. */
const ROLE_STOPPED_FILE = "stopped"

/**
 * How long a hook waits for its agent's binding. The engine records it after the spawn answers, and an agent's
 * first tool call needs a model round trip, so this covers that race; it stays under the hook's own timeout.
 */
const AGENT_BINDING_WAIT_MS = 5000
const AGENT_BINDING_POLL_MS = 100
/** Byte bound on a binding file, which holds one id and one digest. */
const MAX_AGENT_BINDING_BYTES = 1024
/** An agent id as a binding file's name: no separator or dot can leave the bindings directory. */
const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u
const AGENT_BINDING_KEYS = ["roleId", "rulesDigest"]

/** What one role agent is bound to. */
interface AgentBinding {
  readonly roleId: string
  /** The digest sealing the role's rules file, which the hook checks on every call. */
  readonly rulesDigest: string
}

/** Where a hook looks for its binding, and how long it waits for one to appear. */
interface AgentBindings {
  readonly root: string
  readonly waitMs: number
}

/** The shared root of every role's state directory. */
function roleStateRoot(): string {
  return join(makinaStateHome(), ROLE_STATE_DIRECTORY)
}

/** The bindings a hook process reads, under the state root its environment names. */
function liveAgentBindings(): AgentBindings {
  return { root: roleStateRoot(), waitMs: AGENT_BINDING_WAIT_MS }
}

/** The binding file of `agentId`, refusing an id that could not name one. */
function bindingPath(root: string, agentId: string): string {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    throw new Error(asRefusal("role hook input names a malformed agent id"))
  }
  return join(root, AGENT_BINDINGS_DIRECTORY, agentId)
}

/** Records which role `agentId` serves, in one atomic write, so a hook sees all of a binding or none. */
async function writeAgentBinding(
  root: string,
  agentId: string,
  binding: AgentBinding,
): Promise<void> {
  const path = bindingPath(root, agentId)
  await mkdir(join(root, AGENT_BINDINGS_DIRECTORY), {
    recursive: true,
    mode: PRIVATE_DIRECTORY_MODE,
  })
  await writeFileAtomic(path, JSON.stringify(binding), { mode: PRIVATE_FILE_MODE })
}

/** Marks a role stopped: from this write on its hook refuses every tool. */
function markRoleStopped(stateDir: string): Promise<void> {
  return writeFileAtomic(join(stateDir, ROLE_STOPPED_FILE), "", { mode: PRIVATE_FILE_MODE })
}

/** Validates a binding file's text, failing closed on any other shape. */
function parseAgentBinding(text: string, agentId: string): AgentBinding {
  const value = parseJsonText(text)
  if (
    !(
      isPlainRecord(value) &&
      hasExactKeys(value, AGENT_BINDING_KEYS) &&
      typeof value.roleId === "string" &&
      ROLE_SESSION_ID_PATTERN.test(value.roleId) &&
      typeof value.rulesDigest === "string"
    )
  ) {
    throw new Error(asRefusal(`the binding of agent ${agentId} is malformed`))
  }
  return { roleId: value.roleId, rulesDigest: value.rulesDigest }
}

/** The binding of `agentId`, waiting for it within `waitMs`; undefined when none appeared. */
function awaitAgentBinding(
  { root, waitMs }: AgentBindings,
  agentId: string,
): Promise<AgentBinding | undefined> {
  const path = bindingPath(root, agentId)
  const deadline = Date.now() + waitMs
  return repeatSequentially(async () => {
    const text = await readBoundedStateFile(path, MAX_AGENT_BINDING_BYTES)
    if (text !== undefined) {
      return parseAgentBinding(text, agentId)
    }
    if (Date.now() >= deadline) {
      return
    }
    await Bun.sleep(AGENT_BINDING_POLL_MS)
    return REPEAT
  })
}

/**
 * The rules file and digest of the role `agentId` serves, once its binding exists. Refuses an agent with no
 * binding, a role whose stop marker exists, and a role whose engine is gone or unrecorded: none of them may act.
 */
async function boundRoleSeal(
  bindings: AgentBindings,
  agentId: string,
): Promise<{ path: string; digest: string }> {
  const binding = await awaitAgentBinding(bindings, agentId)
  if (binding === undefined) {
    throw new Error(asRefusal(`agent ${agentId} is bound to no role, so its tools are refused`))
  }
  const stateDir = join(bindings.root, binding.roleId)
  if (await pathPresent(join(stateDir, ROLE_STOPPED_FILE))) {
    throw new Error(asRefusal(`role ${binding.roleId} was stopped, so its tools are refused`))
  }
  const owner = await readStateOwner(stateDir)
  if (owner === undefined || !(await ownerIsLive(owner))) {
    throw new Error(
      asRefusal(`the engine of role ${binding.roleId} is gone, so its tools are refused`),
    )
  }
  return { path: stateFiles(stateDir).rules, digest: binding.rulesDigest }
}

export {
  AGENT_BINDING_WAIT_MS,
  type AgentBindings,
  boundRoleSeal,
  liveAgentBindings,
  markRoleStopped,
  roleStateRoot,
  writeAgentBinding,
}
