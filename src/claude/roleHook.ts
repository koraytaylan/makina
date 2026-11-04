/**
 * PreToolUse command hook of a Claude Code role process. Claude Code runs it once per tool call, with
 * the call as JSON on stdin, and it answers allow or deny (with an optional rewritten input) on stdout.
 * Any failure answers a deny: a hook that crashed would let the call through.
 */

import process, { env as processEnvironment } from "node:process"
import { PRODUCT_NAME } from "../commandText.ts"
import { asRefusal, errorMessage, refusalReason } from "../errorMessage.ts"
import { BASH_PROGRAM } from "../execution.ts"
import { existingCanonicalEntries } from "../existingPaths.ts"
import { readBoundedStateBytes } from "../fsBoundedRead.ts"
import { parseJsonText } from "../jsonSpans.ts"
import { isPlainRecord } from "../record.ts"
import {
  checkoutOnlySandboxAvailable,
  checkoutOnlyShellScope,
  confinesToCheckout,
  roleWritableScope,
} from "../roleCheckoutOnly.ts"
import {
  type Confinement,
  type ConfinementMask,
  checkoutOnlyCommand,
  confinedCommand,
  sandboxAvailable,
} from "../roleConfinement.ts"
import { sha256Hex } from "../sha256.ts"
import { ROLE_RULES_DIGEST_VARIABLE, ROLE_RULES_VARIABLE } from "./roleEnv.ts"
import { decideFileUse } from "./roleFileUse.ts"
import { ALLOW, type HookInput, type HookVerdict, refuse } from "./roleFileVerdict.ts"
import {
  actionOfTool,
  BYTES_PER_KIBIBYTE,
  MAX_RULES_FILE_BYTES,
  parseRoleRulesFile,
  type RoleRulesFile,
  ruleVerdict,
} from "./roleRules.ts"
import { HOOK_EVENT } from "./roleSettings.ts"
import { protectedShellRefusal } from "./roleShellAccess.ts"

/** Bound on the hook's stdin: one tool call's JSON, which carries the whole edit or command. */
const MAX_HOOK_INPUT_KIBIBYTES = 4096

/** The refusal a Bash call gets when bubblewrap cannot create the role's sandbox: the command never runs. */
const BASH_SANDBOX_REFUSAL =
  "Bash cannot run for this role, because bubblewrap cannot create the sandbox its shell runs in; the command was not run"

/** The Bash input field the hook forces to foreground, so a role's command always returns its output. */
const RUN_IN_BACKGROUND = "run_in_background"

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
  return { toolName: value.tool_name, toolInput: value.tool_input, cwd: value.cwd }
}

/**
 * Where the role's rules file is and the digest the engine sealed it with. The engine passes both in
 * the role's environment, which the role's own shell cannot change.
 */
interface RulesSeal {
  readonly path: string | undefined
  readonly digest: string | undefined
}

/**
 * Reads the rules file the engine wrote, through the shared no-follow, bounded, regular-file read, and
 * refuses any content whose SHA-256 is not the sealed digest, so a rewritten file never takes effect.
 * A missing file is refused too: the sealed rules must exist for the hook to decide anything.
 */
async function readRulesFile(seal: RulesSeal): Promise<RoleRulesFile> {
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
  return parseRoleRulesFile(value)
}

/**
 * The confinement masks for a sandboxed shell: each protected path that exists, as a directory the
 * shell sees empty or as a file it sees as /dev/null. Absent paths need no mask. A path is masked at
 * its canonical location, since bubblewrap cannot mount over a symbolic link.
 */
async function confinementMasks(protectedPaths: readonly string[]): Promise<ConfinementMask[]> {
  const entries = await existingCanonicalEntries(protectedPaths)
  return entries.map(({ path, stats }): ConfinementMask => {
    if (stats.isDirectory()) {
      return { path, kind: "directory" }
    }
    return { path, kind: "file" }
  })
}

/**
 * Decides one tool call against the role's rules and confinement. A call names an action through
 * actionOfTool; file calls are judged on their canonical path (a link out of the checkout counts as
 * where it leads), Bash runs confined with the protected state masked, and a call no rule covers is denied.
 */
async function decideToolUse(input: HookInput, file: RoleRulesFile): Promise<HookVerdict> {
  if (input.toolName === "ToolSearch") {
    return ALLOW
  }
  const action = actionOfTool(input.toolName)
  if (action === undefined) {
    return refuse(`${input.toolName} is not a tool of this role`)
  }
  if (action === "read" || action === "grep" || action === "glob" || action === "edit") {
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
  const named = await protectedShellRefusal(command, {
    cwd: input.cwd,
    protectedPaths: file.protectedPaths,
    checkout: file.confinement?.checkout,
    environment: processEnvironment,
  })
  if (named !== undefined) {
    return refuse(named)
  }
  const sandboxed = await roleShellCommand(command, file, file.confinement)
  if (sandboxed === undefined) {
    return refuse(BASH_SANDBOX_REFUSAL)
  }
  return {
    decision: "allow",
    updatedInput: {
      ...input.toolInput,
      command: sandboxed,
      [RUN_IN_BACKGROUND]: false,
    },
  }
}

/**
 * The sandboxed form of a confined role's Bash `command`, or undefined when this host cannot create the sandbox
 * the role needs, in which case the command must not run. A checkout-only role (confinesToCheckout) gets the
 * checkout-only shell, which hides the home directory and the per-user and scratch roots; it never falls back to
 * the plain sandbox, since that would show the home directory. Any other confined role gets the plain sandbox.
 * Both sandboxes mask the protected state wherever it lies and give the shell its own process namespace. The
 * static screen before this is an early refusal only; it is not what keeps the role's shell from protected state.
 */
async function roleShellCommand(
  command: string,
  file: RoleRulesFile,
  confinement: Confinement,
): Promise<string | undefined> {
  const masks = await confinementMasks(file.protectedPaths)
  if (confinesToCheckout(file.rules)) {
    if (!(await checkoutOnlySandboxAvailable(confinement.checkout))) {
      return undefined
    }
    const scope = await checkoutOnlyShellScope(confinement, processEnvironment)
    return checkoutOnlyCommand(command, BASH_PROGRAM, confinement, { ...scope, masks })
  }
  if (!(await sandboxAvailable(confinement.checkout))) {
    return undefined
  }
  const { scope } = await roleWritableScope(confinement, processEnvironment)
  return confinedCommand(command, BASH_PROGRAM, confinement, { ...scope, masks })
}

/**
 * The hook's stdout for one stdin payload. Every failure, including an unreadable rules file, is
 * answered as a deny whose reason names it, never thrown.
 */
async function hookResponse(inputText: string, seal: RulesSeal): Promise<Record<string, unknown>> {
  try {
    const input = parseHookInput(inputText)
    const file = await readRulesFile(seal)
    return hookOutput(await decideToolUse(input, file))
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
    (text) =>
      hookResponse(text, {
        path: Bun.env[ROLE_RULES_VARIABLE],
        digest: Bun.env[ROLE_RULES_DIGEST_VARIABLE],
      }),
    (error: unknown) => hookOutput(refuse(errorMessage(error))),
  )
  process.stdout.write(JSON.stringify(response))
}

if (import.meta.main) {
  await answerStdin()
}

export type { RulesSeal }
export { hookResponse, RUN_IN_BACKGROUND }
