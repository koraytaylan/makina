/**
 * The agent type a role runs as, and the state the guard and the role's hook read about it. A type is content
 * addressed: one distinct set of tools, model, effort and system prompt is one registered type, so the set stays
 * small however many roles a run starts. The type carries the role's PreToolUse hook, which is the enforcement of the
 * role: it holds with no mod loaded, and every way it can fail refuses the call.
 */

import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { ROLE_RECORD_FILE, type RoleAgentRecord } from "@makina/claude-guard/hooks/guardSupport.ts"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { shellQuote } from "@makina/core/execution.ts"
import { CLAUDE_CONFIG_DIR_KEY, HOME_KEY } from "@makina/core/externalKeys.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import { canonicalPath } from "@makina/core/fsCanonicalPath.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "@makina/core/fsPath.ts"
import { type HostEnvironment, hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { CLAUDE_HOME_DIRECTORY } from "@makina/core/roleHomeTrees.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import { roleAgentTools } from "./roleAgentTools.ts"
import type { ClaudePin } from "./roleContract.ts"
import { ROLE_TOOL_GUIDANCE } from "./roleRules.ts"
import {
  codeRootBunCommand,
  enforcementHooks,
  HOOK_ABSTAINS,
  HOOK_PROGRAM,
} from "./roleSettings.ts"
import { ROLE_SHELL_GUIDANCE } from "./roleShellJobs.ts"
import type { RoleAgentSpec } from "./roleWire.ts"

/** The generic system prompt of a role; everything specific comes in the packet that is its first turn. */
const ROLE_SYSTEM_PROMPT =
  "You are one role of a Makina factory run. Your first message is your complete task packet: follow it exactly, " +
  `and end your turn with the report it asks for.\n\n${ROLE_SHELL_GUIDANCE}\n\n${ROLE_TOOL_GUIDANCE}`
/** The line a role's system prompt introduces the person's own instructions with. */
const USER_INSTRUCTIONS_HEADING = "The user's global instructions, which apply to all your work:"

/** How a type's name begins; the host prefixes the plugin's name. */
const ROLE_TYPE_NAME_PREFIX = "r-"
/** Hex digits of the content digest in a type's name. */
const ROLE_TYPE_DIGEST_LENGTH = 8
const ROLE_TYPE_DESCRIPTION = "Makina role"
/**
 * The mode that keeps a role's own asks from reaching a person. It is no fence: under an auto-mode session an
 * unanswered call still goes to the classifier, so the hook's answer on every call is what holds.
 */
const ROLE_PERMISSION_MODE = "dontAsk"
/** How every verdict of a role's hook opens, so a hook that says nothing it should is told apart. */
const HOOK_VERDICT_OPENING = '{"hookSpecificOutput":'
const HOOK_NO_VERDICT = "refused: the role hook gave no verdict"

/** The person's own instruction file in Claude Code's configuration directory. */
const USER_INSTRUCTIONS_FILE = "CLAUDE.md"
/** Byte bound on that file: past it the role refuses rather than run with part of the person's instructions. */
const MAX_USER_INSTRUCTIONS_BYTES = 262_144

/** Where a type's definition is written, under the role state root. */
const ROLE_TYPES_DIRECTORY = "agent-types"

/**
 * `command` with every answer that is not a verdict turned into a refusal. A spec hook's plain failure
 * is no refusal, and an exit 0 with no JSON reads as no opinion, which runs the call raw under bypass:
 * only exit 2 stops it, whether the hook crashed, Bun is missing, or it printed nothing of use.
 */
function refusingHookCommand(command: string): string {
  const verdicts = `${shellQuote(HOOK_ABSTAINS)}|${shellQuote(HOOK_VERDICT_OPENING)}*'}'`
  const refuse = `echo ${shellQuote(HOOK_NO_VERDICT)} >&2; exit 2`
  return `out=$(${command}) || { ${refuse}; }; case "$out" in ${verdicts}) printf '%s' "$out";; *) ${refuse};; esac`
}

/** The shell command that runs a role's hook. */
function roleHookCommand(): string {
  return refusingHookCommand(codeRootBunCommand(HOOK_PROGRAM))
}

/** A role's whole system prompt: the generic text, then the person's own instructions when they have any. */
function roleSystemPrompt(userInstructions: string | undefined): string {
  if (userInstructions === undefined) {
    return ROLE_SYSTEM_PROMPT
  }
  return `${ROLE_SYSTEM_PROMPT}\n\n${USER_INSTRUCTIONS_HEADING}\n\n${userInstructions}`
}

/** The type of a role with these rules and this pin, under the name its content gives it. */
function roleAgentSpec(
  rules: readonly PermissionRule[],
  pin: ClaudePin,
  userInstructions: string | undefined,
): RoleAgentSpec {
  const { allowed, disallowed } = roleAgentTools(rules)
  const prompt = roleSystemPrompt(userInstructions)
  const digest = sha256Hex(
    JSON.stringify([allowed, disallowed, pin.model, pin.effort, prompt]),
  ).slice(0, ROLE_TYPE_DIGEST_LENGTH)
  return {
    name: `${ROLE_TYPE_NAME_PREFIX}${digest}`,
    description: ROLE_TYPE_DESCRIPTION,
    prompt,
    tools: allowed,
    disallowedTools: disallowed,
    model: pin.model,
    effort: pin.effort,
    permissionMode: ROLE_PERMISSION_MODE,
    // A role-editable checkout must not steer a role, so nothing of the project's instructions reaches one.
    omitClaudeMd: true,
    hooks: enforcementHooks(roleHookCommand()),
  }
}

/**
 * The person's user-level instructions, and never a project's, or undefined when they keep none. A role's type drops
 * every instruction block, so the engine copies these into its system prompt. The file may be a link a dotfile
 * manager keeps, so it is read where it leads; no role can write there.
 */
async function readUserInstructions(
  environment: HostEnvironment = hostEnvironment(),
): Promise<string | undefined> {
  const directory =
    environment[CLAUDE_CONFIG_DIR_KEY] || join(environment[HOME_KEY] ?? "", CLAUDE_HOME_DIRECTORY)
  if (!directory.startsWith("/")) {
    throw new Error(asRefusal("the environment names no home for the user's instructions"))
  }
  const path = await canonicalPath(join(directory, USER_INSTRUCTIONS_FILE))
  return readBoundedStateFile(path, MAX_USER_INSTRUCTIONS_BYTES)
}

/** Writes a type's definition where the mod reads it, and returns the file. */
async function writeRoleAgentSpec(stateRoot: string, spec: RoleAgentSpec): Promise<string> {
  const directory = join(stateRoot, ROLE_TYPES_DIRECTORY)
  await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const path = join(directory, `${spec.name}.json`)
  await writeFileAtomic(path, JSON.stringify(spec), { mode: PRIVATE_FILE_MODE })
  return path
}

/** Records the checkout and the pin of a role, which the guard reads to place the agent and pin its requests. */
function writeRoleAgentRecord(stateDir: string, record: RoleAgentRecord): Promise<void> {
  return writeFileAtomic(join(stateDir, ROLE_RECORD_FILE), JSON.stringify(record), {
    mode: PRIVATE_FILE_MODE,
  })
}

export {
  HOOK_NO_VERDICT,
  MAX_USER_INSTRUCTIONS_BYTES,
  readUserInstructions,
  refusingHookCommand,
  roleAgentSpec,
  roleSystemPrompt,
  USER_INSTRUCTIONS_FILE,
  writeRoleAgentRecord,
  writeRoleAgentSpec,
}
