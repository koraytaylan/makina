/**
 * PreToolUse command hook of a Claude Code role. Claude Code runs it once per tool call, with the call as
 * JSON on stdin, and it answers allow or deny (with an optional rewritten input) on stdout. Any failure
 * answers a deny: a hook that crashed would let the call through. It finds the role's rules through the
 * seal in a role process's environment or, for a role agent, through the binding of its agent id; all it
 * judges comes from those rules, never from the environment it happens to run in. A role agent's engine calls also
 * get the role's credential stamped on them here, since those calls share the main session's server.
 */

import { utimes } from "node:fs/promises"
import { dirname } from "node:path"
import process from "node:process"
import { PRODUCT_NAME } from "@makina/core/commandText.ts"
import { asRefusal, errorMessage, refusalReason } from "@makina/core/errorMessage.ts"
import { MAKINA_ROLE_CREDENTIAL_KEY } from "@makina/core/externalKeys.ts"
import { readBoundedStateBytes } from "@makina/core/fsBoundedRead.ts"
import { canonicalPath } from "@makina/core/fsCanonicalPath.ts"
import { type HostEnvironment, hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import { noop } from "@makina/core/noop.ts"
import { inPathTree } from "@makina/core/planPaths.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import { sandboxMechanism } from "@makina/core/roleConfinement.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import {
  type AgentBindings,
  boundRoleSeal,
  liveAgentBindings,
  readRoleCredential,
} from "./roleAgentBinding.ts"
import { ROLE_RULES_DIGEST_VARIABLE, ROLE_RULES_VARIABLE } from "./roleEnv.ts"
import { ALLOW, type HookInput, type HookVerdict, refuse } from "./roleFileVerdict.ts"
import type { SealedRules } from "./roleHookShell.ts"
import {
  actionOfTool,
  BYTES_PER_KIBIBYTE,
  isRoleAgentEngineTool,
  MAX_RULES_FILE_BYTES,
  parseRoleRulesFile,
  type RoleRulesFile,
  ruleVerdict,
} from "./roleRules.ts"
import { HOOK_ABSTAINS, HOOK_EVENT } from "./roleSettings.ts"
import { HANDBACK_TOOL } from "./roleWire.ts"

/** Bound on the hook's stdin: one tool call's JSON, which carries the whole edit or command. */
const MAX_HOOK_INPUT_KIBIBYTES = 4096

/** The refusal a Bash call gets when the platform's sandbox cannot be created for the role: the command never runs. */
const BASH_SANDBOX_REFUSAL = `Bash cannot run for this role, because ${sandboxMechanism()} cannot create the sandbox its shell runs in; the command was not run`

/** The Bash input field the hook forces to foreground, so a role's command always returns its output. */
const RUN_IN_BACKGROUND = "run_in_background"

/**
 * The Bash input field the hook forces to the longest wait, since a shorter one moves a command to the background
 * sooner; a command that outlives even this one still moves there, where its shell job record (roleShellJobs.ts) is
 * how the role sees and stops it.
 */
const BASH_TIMEOUT = "timeout"
/** The longest wait Claude Code's Bash tool takes, in milliseconds. */
const ROLE_BASH_TIMEOUT_MS = 600_000

/** The JSON Claude Code reads from a PreToolUse hook's stdout. */
function hookOutput(verdict: HookVerdict): Record<string, unknown> {
  const specific: Record<string, unknown> = { hookEventName: HOOK_EVENT }
  if (verdict.decision === "deny") {
    specific.permissionDecision = "deny"
    specific.permissionDecisionReason = verdict.reason
  } else {
    specific.permissionDecision = "allow"
    if (verdict.updatedInput !== undefined) {
      specific.updatedInput = verdict.updatedInput
    }
  }
  return { hookSpecificOutput: specific }
}

/** Parses the hook's stdin as one tool call, refusing anything that is not that shape. */
function parseHookInput(text: string): HookInput {
  const value = parseJsonText(text)
  if (value === undefined) {
    throw new Error(asRefusal("role hook input is not JSON"))
  }
  if (
    !(
      isPlainRecord(value) &&
      typeof value.tool_name === "string" &&
      isPlainRecord(value.tool_input) &&
      typeof value.cwd === "string" &&
      value.cwd.startsWith("/")
    )
  ) {
    throw new Error(asRefusal("role hook input must name a tool, its input and an absolute cwd"))
  }
  const input = { toolName: value.tool_name, toolInput: value.tool_input, cwd: value.cwd }
  if (typeof value.agent_id === "string") {
    return { ...input, agentId: value.agent_id }
  }
  return input
}

/**
 * Where a role process's rules file is and the digest the engine sealed it with. The engine passes both in
 * the process's environment, which the role's own shell cannot change.
 */
interface RulesSeal {
  readonly path: string | undefined
  readonly digest: string | undefined
}

/** The seal `environment` names: a role process's own, and none for a role agent, whose binding gives its seal. */
function environmentSeal(environment: HostEnvironment = hostEnvironment()): RulesSeal {
  return {
    path: environment[ROLE_RULES_VARIABLE],
    digest: environment[ROLE_RULES_DIGEST_VARIABLE],
  }
}

/**
 * Reads the rules file the engine wrote, through the shared no-follow, bounded, regular-file read, and
 * refuses any content whose SHA-256 is not the sealed digest, so a rewritten file never takes effect.
 * A missing file is refused too: the sealed rules must exist for the hook to decide anything.
 */
async function readRulesFile(seal: RulesSeal): Promise<SealedRules> {
  const { path, digest } = seal
  if (path === undefined || !path.startsWith("/")) {
    throw new Error(asRefusal(`${ROLE_RULES_VARIABLE} must name the role's rules file`))
  }
  if (digest === undefined) {
    throw new Error(asRefusal(`${ROLE_RULES_DIGEST_VARIABLE} must seal the role's rules file`))
  }
  const bytes = await readBoundedStateBytes(path, MAX_RULES_FILE_BYTES)
  if (bytes === undefined) {
    throw new Error(asRefusal(`${path} is missing`))
  }
  if (sha256Hex(bytes) !== digest) {
    throw new Error(
      asRefusal(`role rules file does not match the digest ${PRODUCT_NAME} sealed it with`),
    )
  }
  const value = parseJsonText(bytes.toString("utf8"))
  if (value === undefined) {
    throw new Error(asRefusal(`${path} is not valid JSON`))
  }
  return { file: parseRoleRulesFile(value), path, digest }
}

/**
 * Decides one tool call against the role's rules and confinement. A call names an action through
 * actionOfTool; file calls are judged on their canonical path (a link out of the checkout counts as
 * where it leads) and held to the absolute path that was judged, Bash runs confined with the protected state
 * masked, and a call no rule covers is denied.
 */
async function decideToolUse(input: HookInput, sealed: SealedRules): Promise<HookVerdict> {
  const { file } = sealed
  if (input.toolName === "ToolSearch") {
    return ALLOW
  }
  const now = new Date()
  await utimes(sealed.path, now, now).catch(noop)
  const action = actionOfTool(input.toolName)
  if (action === undefined) {
    return refuse(`${input.toolName} is not a tool of this role`)
  }
  if (action === "read" || action === "grep" || action === "glob" || action === "edit") {
    const { decideFileUse } = await import("./roleFileUse.ts")
    return decideFileUse(input, file, action)
  }
  if (ruleVerdict(file.rules, action, ["*"]) === "deny") {
    return refuse(`${input.toolName} is not allowed for this role`)
  }
  if (action !== "shell") {
    return ALLOW
  }
  if (file.confinement === null) {
    return refuse("Bash has no confinement for this role, so it cannot run")
  }
  const { command } = input.toolInput
  if (typeof command !== "string" || command.length === 0) {
    return refuse("Bash call names no command")
  }
  const { protectedShellRefusal } = await import("./roleShellAccess.ts")
  const named = await protectedShellRefusal(command, {
    cwd: input.cwd,
    protectedPaths: file.protectedPaths,
    checkout: file.confinement.checkout,
    environment: file.environment,
    canonicalProtectedPaths: true,
  })
  if (named !== undefined) {
    return refuse(named)
  }
  const { roleShellCommand } = await import("./roleHookShell.ts")
  const sandboxed = await roleShellCommand(command, sealed, file.confinement)
  if (sandboxed === undefined) {
    return refuse(BASH_SANDBOX_REFUSAL)
  }
  return {
    decision: "allow",
    updatedInput: {
      ...input.toolInput,
      command: sandboxed,
      [RUN_IN_BACKGROUND]: false,
      [BASH_TIMEOUT]: ROLE_BASH_TIMEOUT_MS,
    },
  }
}

/**
 * The refusal of a role agent working outside its checkout, which proves the guard placed it. A role process
 * has no such check: it starts in its checkout, and its shell's `cd` moves the `cwd` a later call reports.
 */
async function misplacedAgentRefusal(
  cwd: string,
  { confinement }: RoleRulesFile,
): Promise<HookVerdict | undefined> {
  if (confinement === null) {
    return refuse("this role agent has no recorded checkout, so its tools are refused")
  }
  if (inPathTree(await canonicalPath(cwd), confinement.checkout)) {
    return undefined
  }
  return refuse(
    `this role agent runs in ${cwd}, outside its checkout ${confinement.checkout}, so its tools are refused`,
  )
}

/**
 * An allowed engine call of a role agent with the role's credential stamped on it, whatever the model put there: the
 * call reaches the engine over the main session's server, so the stamp is what names the role it runs for.
 */
async function stampedVerdict(
  input: HookInput,
  verdict: HookVerdict,
  stateDir: string,
): Promise<HookVerdict> {
  if (verdict.decision === "deny" || !isRoleAgentEngineTool(input.toolName)) {
    return verdict
  }
  return {
    decision: "allow",
    updatedInput: {
      ...input.toolInput,
      [MAKINA_ROLE_CREDENTIAL_KEY]: await readRoleCredential(stateDir),
    },
  }
}

/** Judges one tool call by a role process's seal, or by the binding of the agent that made the call. */
async function judgeToolCall(
  input: HookInput,
  seal: RulesSeal,
  agents: AgentBindings,
): Promise<HookVerdict> {
  const { agentId } = input
  if (agentId === undefined || seal.path !== undefined || seal.digest !== undefined) {
    return decideToolUse(input, await readRulesFile(seal))
  }
  const sealed = await readRulesFile(await boundRoleSeal(agents, agentId))
  const misplaced = await misplacedAgentRefusal(input.cwd, sealed.file)
  if (misplaced !== undefined) {
    return misplaced
  }
  return stampedVerdict(input, await decideToolUse(input, sealed), dirname(sealed.path))
}

/**
 * The hook's verdict for one stdin payload, or undefined when it abstains (HANDBACK_TOOL). Every
 * failure, including an unreadable rules file or binding, is answered as a deny whose reason names it,
 * never thrown.
 */
async function hookResponse(
  inputText: string,
  seal: RulesSeal,
  agents: AgentBindings = liveAgentBindings(),
): Promise<Record<string, unknown> | undefined> {
  try {
    const input = parseHookInput(inputText)
    if (input.toolName === HANDBACK_TOOL) {
      return undefined
    }
    return hookOutput(await judgeToolCall(input, seal, agents))
  } catch (error) {
    return hookOutput(refuse(`role enforcement failed: ${refusalReason(errorMessage(error))}`))
  }
}

/** Reads all of stdin, refusing more than the input bound. */
async function readStdin(): Promise<string> {
  const maxBytes = MAX_HOOK_INPUT_KIBIBYTES * BYTES_PER_KIBIBYTE
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk)
    total += buffer.length
    if (total > maxBytes) {
      throw new Error(asRefusal(`role hook input exceeds ${maxBytes} bytes`))
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString("utf8")
}

/** Answers one tool call on stdout; an unreadable stdin is itself answered as a deny. */
async function answerStdin(): Promise<void> {
  const response = await readStdin().then(
    (text) => hookResponse(text, environmentSeal()),
    (error: unknown) => hookOutput(refuse(errorMessage(error))),
  )
  if (response === undefined) {
    process.stdout.write(HOOK_ABSTAINS)
    return
  }
  process.stdout.write(JSON.stringify(response))
}

if (import.meta.main) {
  await answerStdin()
}

export type { RulesSeal }
export { BASH_TIMEOUT, environmentSeal, hookResponse, ROLE_BASH_TIMEOUT_MS, RUN_IN_BACKGROUND }
