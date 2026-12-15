/**
 * Everything before a role agent's first tool call: the checks a role must pass to start, the state its guard and
 * its hook read, and the files a request hands the mod. A refused start writes nothing, and a role's start checks
 * run in the same order and with the same meaning as a role process's.
 */

import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { ROLE_COMPACTIONS_DIRECTORY } from "@makina/claude-guard/hooks/guardSupport.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "@makina/core/fsPath.ts"
import { writeAgentBinding, writeRoleCredential } from "./roleAgentBinding.ts"
import {
  readUserInstructions,
  roleAgentSpec,
  writeRoleAgentRecord,
  writeRoleAgentSpec,
} from "./roleAgentSpec.ts"
import type { AgentRole, AgentTurn } from "./roleAgentTurns.ts"
import type { RoleSpec } from "./roleContract.ts"
import { writePreparedShellEnvironment, writeShellScope } from "./roleHookShell.ts"
import { stateFiles } from "./roleProcessStateFiles.ts"
import { requireSafeWritableTrees } from "./roleProcessWritable.ts"
import { rulesFileDigest } from "./roleRules.ts"
import { requireRoleSandbox } from "./roleSandboxStart.ts"
import { roleRulesFile } from "./roleSettings.ts"
import { makeOwnedStateDirectory } from "./roleStateOwner.ts"
import type { RoleSession } from "./sessionState.ts"

/** What a role's start reads of the engine. */
interface RoleStartScope {
  readonly stateRoot: string
  readonly protectedPaths: readonly string[]
  /** The checks a role must pass to start; absent, {@link requireRoleStart}. */
  readonly checkStart?: (spec: Omit<RoleSpec, "bridge">, signal: AbortSignal) => Promise<void>
}

/** One turn on its way to a role, with the environment the role starts in. */
interface RoleTurnStart {
  readonly role: RoleSession
  readonly turn: AgentTurn
  readonly env: Readonly<Record<string, string>>
}

/** A prepared role: what it holds, and the digest its binding seals its rules with. */
interface PreparedRole {
  readonly agent: AgentRole
  readonly rulesDigest: string
}

/** The file a role's next prompt crosses in, unique to its admission. */
function promptFilePath(stateDir: string, admissionId: string): string {
  return join(stateDir, `prompt-${admissionId}.txt`)
}

/** The start's view of a role. */
function roleStartSpec(
  scope: RoleStartScope,
  role: RoleSession,
  env: Readonly<Record<string, string>>,
): Omit<RoleSpec, "bridge"> {
  return {
    sessionId: role.sessionId,
    title: role.title,
    cwd: role.confinement.checkout,
    pin: role.pin,
    rules: role.rules,
    env,
    stateDir: join(scope.stateRoot, role.sessionId),
    confinement: role.confinement,
    maskPaths: scope.protectedPaths,
  }
}

/** The start gates of a role: its sandbox must be creatable, and no writable tree may reach protected state. */
async function requireRoleStart(
  spec: Omit<RoleSpec, "bridge">,
  signal: AbortSignal,
): Promise<void> {
  await requireRoleSandbox(spec)
  await requireSafeWritableTrees(spec, signal)
}

/**
 * Passes a role's start checks and writes the state its agent is judged by. Its rules are refused or accepted first,
 * then its gates are passed, and only then is anything written; the owner record comes first of all, so a crash
 * leaves no directory a later engine cannot judge.
 */
async function prepareRoleAgent(
  scope: RoleStartScope,
  { role, env, credential }: Pick<RoleTurnStart, "role" | "env"> & { readonly credential: string },
  signal: AbortSignal,
): Promise<PreparedRole> {
  const spec = roleStartSpec(scope, role, env)
  const rulesFile = roleRulesFile(spec)
  await (scope.checkStart ?? requireRoleStart)(spec, signal)
  const instructions = await readUserInstructions()
  const { stateDir } = spec
  const rulesDigest = rulesFileDigest({ ...rulesFile })
  await makeOwnedStateDirectory(stateDir)
  await mkdir(join(stateDir, ROLE_COMPACTIONS_DIRECTORY), {
    recursive: true,
    mode: PRIVATE_DIRECTORY_MODE,
  })
  await writeFileAtomic(stateFiles(stateDir).rules, JSON.stringify(rulesFile), {
    mode: PRIVATE_FILE_MODE,
  })
  if (scope.checkStart === undefined) {
    await writeShellScope(stateDir, rulesFile, rulesDigest)
  } else {
    await writePreparedShellEnvironment(stateDir, rulesFile)
  }
  await writeRoleCredential(stateDir, credential)
  await writeRoleAgentRecord(stateDir, {
    checkout: spec.cwd,
    model: role.pin.model,
    effort: role.pin.effort,
  })
  const specFile = await writeRoleAgentSpec(
    scope.stateRoot,
    roleAgentSpec(role.rules, role.pin, instructions),
  )
  return {
    agent: {
      stateDir,
      agentId: undefined,
      specFile,
      credential,
      turns: [],
      compactions: new Set(),
      stopAsked: false,
      foreignTurns: 0,
      lastActivityAt: Date.now(),
    },
    rulesDigest,
  }
}

/** Writes a turn's prompt where the mod reads it. */
async function writePromptFile(
  stateDir: string,
  admissionId: string,
  text: string,
): Promise<string> {
  const path = promptFilePath(stateDir, admissionId)
  await writeFileAtomic(path, text, { mode: PRIVATE_FILE_MODE })
  return path
}

/** Binds a spawned agent to its role, which is what lets its hook answer anything but a refusal. */
function bindAgent(
  scope: RoleStartScope,
  role: RoleSession,
  agentId: string,
  rulesDigest: string,
): Promise<void> {
  return writeAgentBinding(scope.stateRoot, agentId, { roleId: role.sessionId, rulesDigest })
}

/** Removes what a role's start wrote. */
function removeRoleState(stateDir: string): Promise<void> {
  return rm(stateDir, { recursive: true, force: true })
}

export type { PreparedRole, RoleStartScope, RoleTurnStart }
export { bindAgent, prepareRoleAgent, removeRoleState, writePromptFile }
