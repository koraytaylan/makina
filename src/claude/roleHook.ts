/**
 * PreToolUse command hook of a Claude Code role process. Claude Code runs it once per tool call, with
 * the call as JSON on stdin, and it answers allow or deny (with an optional rewritten input) on stdout.
 * Any failure answers a deny: a hook that crashed would let the call through.
 */

import { constants } from "node:fs"
import { type FileHandle, open } from "node:fs/promises"
import { relative, resolve } from "node:path"
import process from "node:process"
import { asRefusal, errorMessage, refusalReason } from "../errorMessage.ts"
import { canonicalPath, lstatIfPresent } from "../fsPath.ts"
import { parseJsonText } from "../jsonSpans.ts"
import { inPathTree } from "../planPaths.ts"
import { isPlainRecord } from "../record.ts"
import {
  type ConfinementMask,
  confinedCommand,
  confinedWriteAllowed,
  confinementRefusal,
} from "../roleConfinement.ts"
import { REPEAT, repeatSequentially } from "../sequential.ts"
import { sha256Hex } from "../sha256.ts"
import { ROLE_RULES_DIGEST_VARIABLE, ROLE_RULES_VARIABLE } from "./roleEnv.ts"
import {
  actionOfTool,
  BYTES_PER_KIBIBYTE,
  MAX_RULES_FILE_BYTES,
  parseRoleRulesFile,
  type RoleRulesFile,
  ruleVerdict,
} from "./roleRules.ts"
import { HOOK_EVENT } from "./roleSettings.ts"

/** Bound on the hook's stdin: one tool call's JSON, which carries the whole edit or command. */
const MAX_HOOK_INPUT_KIBIBYTES = 4096

/** The shell a rewritten Bash command runs under, inside the confinement. */
const ROLE_SHELL = "/bin/bash"

/** The Bash input field the hook forces to foreground, so a role's command always returns its output. */
const RUN_IN_BACKGROUND = "run_in_background"

const ALLOW: HookVerdict = { decision: "allow" }

/** The tool call the hook reads from Claude Code's stdin, under camelCase names. */
interface HookInput {
  readonly toolName: string
  readonly toolInput: Record<string, unknown>
  readonly cwd: string
}

/** The hook's answer: an allow (optionally with the rewritten tool input) or a deny with its reason. */
type HookVerdict =
  | { readonly decision: "allow"; readonly updatedInput?: Record<string, unknown> }
  | { readonly decision: "deny"; readonly reason: string }

/** A deny whose reason carries the refusal prefix, as every host refusal does. */
function refuse(reason: string): HookVerdict {
  return { decision: "deny", reason: asRefusal(reason) }
}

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
 * Reads from the start of `handle` until the buffer is full or the file ends. A single read may return
 * fewer bytes than asked for without being the end, so one short read never truncates the file.
 */
function readToLimit(handle: Pick<FileHandle, "read">, buffer: Buffer): Promise<number> {
  let filled = 0
  return repeatSequentially(async () => {
    if (filled >= buffer.length) {
      return filled
    }
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled)
    if (bytesRead === 0) {
      return filled
    }
    filled += bytesRead
    return REPEAT
  })
}

/**
 * Reads the rules file the engine wrote, through a no-follow, bounded, regular-file read, and refuses
 * any content whose SHA-256 is not the sealed digest, so a rewritten file never takes effect.
 */
async function readRulesFile(seal: RulesSeal): Promise<RoleRulesFile> {
  const { path, digest } = seal
  if (path === undefined || !path.startsWith("/")) {
    throw new Error(asRefusal(`${ROLE_RULES_VARIABLE} must name the role's rules file`))
  }
  if (digest === undefined) {
    throw new Error(asRefusal(`${ROLE_RULES_DIGEST_VARIABLE} must seal the role's rules file`))
  }
  const maxBytes = MAX_RULES_FILE_BYTES
  const flags = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK
  const handle = await open(path, flags)
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error(asRefusal("role rules file must be a regular file"))
    }
    const buffer = Buffer.alloc(maxBytes + 1)
    const bytesRead = await readToLimit(handle, buffer)
    if (bytesRead > maxBytes) {
      throw new Error(asRefusal(`role rules file exceeds ${maxBytes} bytes`))
    }
    const bytes = buffer.subarray(0, bytesRead)
    if (sha256Hex(bytes) !== digest) {
      throw new Error(
        asRefusal("role rules file does not match the digest the engine sealed it with"),
      )
    }
    return parseRoleRulesFile(JSON.parse(bytes.toString("utf8")))
  } finally {
    await handle.close()
  }
}

/**
 * The path a file tool names: file_path or notebook_path, else for a search (Grep, Glob) its
 * optional path, which defaults to the working directory.
 */
function pathArgument(toolName: string, input: Record<string, unknown>, cwd: string): string {
  let candidate = input.file_path ?? input.notebook_path
  if (candidate === undefined && (toolName === "Grep" || toolName === "Glob")) {
    candidate = input.path ?? cwd
  }
  if (typeof candidate !== "string" || candidate.length === 0) {
    throw new Error(asRefusal(`${toolName} call names no path`))
  }
  return candidate
}

/**
 * The confinement masks for a sandboxed shell: each protected path that exists, as a directory the
 * shell sees empty or as a file it sees as /dev/null. Absent paths need no mask.
 */
async function confinementMasks(protectedPaths: readonly string[]): Promise<ConfinementMask[]> {
  const found = await Promise.all(
    protectedPaths.map(async (path): Promise<ConfinementMask | undefined> => {
      const stats = await lstatIfPresent(path)
      if (stats === undefined) {
        return undefined
      }
      if (stats.isDirectory()) {
        return { path, kind: "directory" }
      }
      return { path, kind: "file" }
    }),
  )
  return found.filter((mask): mask is ConfinementMask => mask !== undefined)
}

/** Judges a read, search or edit: protected state first, then the rules, then write confinement. */
async function decideFileUse(
  input: HookInput,
  file: RoleRulesFile,
  action: string,
): Promise<HookVerdict> {
  const path = pathArgument(input.toolName, input.toolInput, input.cwd)
  const target = await canonicalPath(resolve(input.cwd, path))
  const protectedPaths = await Promise.all(file.protectedPaths.map((p) => canonicalPath(p)))
  if (protectedPaths.some((protectedPath) => inPathTree(target, protectedPath))) {
    return refuse(`${path} holds role state and is not reachable from this role`)
  }
  // A search of a tree that holds role state would read the state through the search itself.
  if (protectedPaths.some((protectedPath) => inPathTree(protectedPath, target))) {
    return refuse(`${path} contains role state and is not searchable from this role`)
  }
  const root = file.confinement?.checkout ?? (await canonicalPath(input.cwd))
  const candidates = [target]
  if (inPathTree(target, root)) {
    candidates.push(relative(root, target) || ".")
  }
  if (ruleVerdict(file.rules, action, candidates) === "deny") {
    return refuse(`${input.toolName} on ${path} is not allowed for this role`)
  }
  if (
    action === "edit" &&
    file.confinement !== null &&
    !(await confinedWriteAllowed(target, input.cwd, file.confinement))
  ) {
    return refuse(confinementRefusal(path, file.confinement))
  }
  return ALLOW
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
  const masks = await confinementMasks(file.protectedPaths)
  return {
    decision: "allow",
    updatedInput: {
      ...input.toolInput,
      command: confinedCommand(command, ROLE_SHELL, file.confinement, masks),
      [RUN_IN_BACKGROUND]: false,
    },
  }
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
export { hookResponse, readToLimit }
