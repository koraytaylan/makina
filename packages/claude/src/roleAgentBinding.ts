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
import {
  AGENT_BINDINGS_DIRECTORY,
  AGENT_ID_PATTERN,
  ROLE_STATE_DIRECTORY,
} from "@makina/claude-guard/hooks/guardSupport.ts"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  pathPresent,
  writeFileAtomic,
} from "@makina/core/fsPath.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import { hasExactKeys, isPlainRecord } from "@makina/core/record.ts"
import { REPEAT, repeatSequentially } from "@makina/core/sequential.ts"
import { makinaStateHome } from "@makina/core/stateHome.ts"
import { ROLE_SESSION_ID_PATTERN } from "./roleContract.ts"
import { ownerIsLive } from "./roleProcessRegistry.ts"
import { stateFiles } from "./roleProcessStateFiles.ts"
import { readStateOwner } from "./roleStateOwner.ts"
import { recordRunEvent } from "./runEvents.ts"

/** The marker in a role's state directory that refuses all its tools once the role is stopped. */
const ROLE_STOPPED_FILE = "stopped"
/** The file in a role's state directory holding the credential its hook stamps on the role's engine calls. */
const ROLE_CREDENTIAL_FILE = "credential"

/**
 * How long a hook waits for its agent's binding. The engine records it after the spawn answers, and an agent's
 * first tool call needs a model round trip, so this covers that race; it stays under the hook's own timeout.
 */
const AGENT_BINDING_WAIT_MS = 5000
const AGENT_BINDING_POLL_MS = 100
/** Byte bound on a binding file, which holds one id and one digest. */
const MAX_AGENT_BINDING_BYTES = 1024
/** Byte bound on a role's credential file. */
const MAX_ROLE_CREDENTIAL_BYTES = 1024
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

/** Records the credential a role's hook stamps on its engine calls. */
function writeRoleCredential(stateDir: string, credential: string): Promise<void> {
  return writeFileAtomic(join(stateDir, ROLE_CREDENTIAL_FILE), credential, {
    mode: PRIVATE_FILE_MODE,
  })
}

/** The credential recorded for a role; a role without one is refused, since its calls would carry no identity. */
async function readRoleCredential(stateDir: string): Promise<string> {
  const path = join(stateDir, ROLE_CREDENTIAL_FILE)
  const credential = await readBoundedStateFile(path, MAX_ROLE_CREDENTIAL_BYTES)
  if (!credential) {
    throw new Error(asRefusal(`role credential ${path} is missing`))
  }
  return credential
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
  let announced = false
  return repeatSequentially(async () => {
    const text = await readBoundedStateFile(path, MAX_AGENT_BINDING_BYTES)
    if (text !== undefined) {
      return parseAgentBinding(text, agentId)
    }
    if (Date.now() >= deadline) {
      return
    }
    if (!announced) {
      announced = true
      recordRunEvent(`Waiting for role agent ${agentId} to bind to its role.`)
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
  readRoleCredential,
  roleStateRoot,
  writeAgentBinding,
  writeRoleCredential,
}
