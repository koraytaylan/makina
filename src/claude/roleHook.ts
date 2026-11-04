/**
 * PreToolUse command hook of a Claude Code role process. Claude Code runs it once per tool call, with
 * the call as JSON on stdin, and it answers allow or deny (with an optional rewritten input) on stdout.
 * Any failure answers a deny: a hook that crashed would let the call through.
 */

import process, { env as processEnvironment } from "node:process"
import { fileURLToPath } from "node:url"
import { checkoutState } from "../checkoutSnapshot.ts"
import { PRODUCT_NAME } from "../commandText.ts"
import { asRefusal, errorMessage, refusalReason } from "../errorMessage.ts"
import { BASH_PROGRAM, shellQuote } from "../execution.ts"
import { existingCanonicalEntries } from "../existingPaths.ts"
import { readBoundedStateBytes } from "../fsPath.ts"
import { parseJsonText } from "../jsonSpans.ts"
import { isPlainRecord } from "../record.ts"
import {
  checkoutOnlySandboxAvailable,
  checkoutOnlyShellScope,
  confinesToCheckout,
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
import { ALLOW, decideFileUse, type HookInput, type HookVerdict, refuse } from "./roleFileUse.ts"
import {
  actionOfTool,
  BYTES_PER_KIBIBYTE,
  MAX_RULES_FILE_BYTES,
  parseRoleRulesFile,
  type RoleRulesFile,
  ruleVerdict,
} from "./roleRules.ts"
import { codeRootBunCommand, HOOK_EVENT } from "./roleSettings.ts"
import { protectedShellRefusal } from "./roleShellAccess.ts"

/** Bound on the hook's stdin: one tool call's JSON, which carries the whole edit or command. */
const MAX_HOOK_INPUT_KIBIBYTES = 4096

/** The program that judges the main working tree after an unsandboxed command (see roleShellGuard.ts). */
const GUARD_PROGRAM = fileURLToPath(new URL("./roleShellGuard.ts", import.meta.url))

/** The shell variables the rewritten command keeps the command's, its session's and the guard's statuses in. */
const COMMAND_STATUS_VARIABLE = "__makina_status"
const COMMAND_PID_VARIABLE = "__makina_pid"
/** The shell variable the rewritten command keeps the watcher that stops the command's session in. */
const COMMAND_WATCH_VARIABLE = "__makina_watch"
/** The seconds between the watcher's checks that the shell which started a command is still alive. */
const COMMAND_WATCH_INTERVAL_SECONDS = 1
const GUARD_STATUS_VARIABLE = "__makina_guard"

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
  return {
    decision: "allow",
    updatedInput: {
      ...input.toolInput,
      command: await roleShellCommand(command, file, file.confinement),
      [RUN_IN_BACKGROUND]: false,
    },
  }
}

/**
 * The sandboxed form of a confined role's Bash `command`. A checkout-only role (confinesToCheckout) gets the
 * checkout-only shell where this host can run it, which hides the home directory and the per-user and scratch
 * roots; elsewhere it gets the plain sandbox, which leaves the home directory visible. Any other confined role
 * gets the plain sandbox. Both sandboxes mask the protected state wherever it lies. Without bubblewrap the
 * command runs under the plain write confinement, guarded so a change to the main working tree is refused
 * (the role keeps its shell); its reads are not masked there, since masking needs the sandbox.
 */
async function roleShellCommand(
  command: string,
  file: RoleRulesFile,
  confinement: Confinement,
): Promise<string> {
  if (
    confinesToCheckout(file.rules) &&
    (await checkoutOnlySandboxAvailable(confinement.checkout))
  ) {
    const scope = await checkoutOnlyShellScope(confinement, processEnvironment)
    const masks = await confinementMasks(file.protectedPaths)
    return checkoutOnlyCommand(command, BASH_PROGRAM, confinement, { ...scope, masks })
  }
  if (await sandboxAvailable(confinement.checkout)) {
    const masks = await confinementMasks(file.protectedPaths)
    return confinedCommand(command, BASH_PROGRAM, confinement, masks)
  }
  return guardedMainTreeCommand(command, confinement)
}

/**
 * The unsandboxed form of a role's Bash `command`: the command runs as it is, and the guard runs after it
 * with the main working tree's state recorded here, before the command starts. The command runs in its own
 * bash so an `exit` in it cannot skip the guard, and the status it returns is the status the role sees.
 * Where `setsid` exists the command leads its own session, so a process it leaves behind is not reached by
 * a signal to the shell's group. The session is therefore killed when the command returns, when the shell
 * is interrupted (TERM, INT, HUP, QUIT), and by a watcher once the shell is gone, so the command never
 * outlives the shell untracked. The command's stdin stays the shell's stdin. A checkout that is the main
 * working tree has nothing to guard.
 */
async function guardedMainTreeCommand(command: string, confinement: Confinement): Promise<string> {
  if (confinement.repository === confinement.checkout) {
    return command
  }
  const before = await checkoutState(confinement.repository)
  const payload = JSON.stringify({ confinement, before })
  const guard = `(${codeRootBunCommand(GUARD_PROGRAM, [payload])})`
  const commandLine = `${BASH_PROGRAM} -c ${shellQuote(command)}`
  const pid = `"$${COMMAND_PID_VARIABLE}"`
  const watchPid = `"$${COMMAND_WATCH_VARIABLE}"`
  const killSession = `kill -KILL -- -${pid} 2>/dev/null`
  const watchLine = `while kill -0 "$1" 2>/dev/null; do sleep ${COMMAND_WATCH_INTERVAL_SECONDS}; done; kill -KILL -- -"$2" 2>/dev/null`
  return [
    `if command -v setsid >/dev/null 2>&1; then setsid ${commandLine} 0<&0 & ${COMMAND_PID_VARIABLE}=$!; setsid ${BASH_PROGRAM} -c ${shellQuote(watchLine)} _ $$ ${pid} & ${COMMAND_WATCH_VARIABLE}=$!; trap ${shellQuote(killSession)} TERM INT HUP QUIT; wait ${pid}; ${COMMAND_STATUS_VARIABLE}=$?; trap - TERM INT HUP QUIT; ${killSession}; kill -KILL ${watchPid} 2>/dev/null; else ${commandLine}; ${COMMAND_STATUS_VARIABLE}=$?; fi`,
    guard,
    `${GUARD_STATUS_VARIABLE}=$?`,
    `if [ "$${GUARD_STATUS_VARIABLE}" -eq 0 ]; then (exit "$${COMMAND_STATUS_VARIABLE}"); else (exit "$${GUARD_STATUS_VARIABLE}"); fi`,
  ].join("; ")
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
