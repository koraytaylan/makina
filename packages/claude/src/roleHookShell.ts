/**
 * The role hook's rewrite of a Bash call: the sandboxed form of the command, with the protected state masked and
 * the shell's scope and environment taken from the role's sealed rules, never from the process the hook runs in.
 */

import { lstat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { BASH_PROGRAM } from "@makina/core/execution.ts"
import { existingCanonicalEntries } from "@makina/core/existingPaths.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import {
  lstatIfPresent,
  PERMISSION_MODULUS,
  PRIVATE_FILE_MODE,
  writeFileAtomic,
} from "@makina/core/fsPath.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import { hasExactKeys, isPlainRecord } from "@makina/core/record.ts"
import {
  checkoutOnlySandboxAvailable,
  checkoutOnlyShellScope,
  confinesToCheckout,
  roleWritableScope,
} from "@makina/core/roleCheckoutOnly.ts"
import {
  type CheckoutOnlyShellScope,
  type ConfinedShellScope,
  type Confinement,
  type ConfinementMask,
  checkoutOnlyCommand,
  confinedCommand,
  sandboxAvailable,
} from "@makina/core/roleConfinement.ts"
import { environmentFileContent } from "@makina/core/roleShellEnvironment.ts"
import { allowsShell, MAX_RULES_FILE_BYTES, type RoleRulesFile } from "./roleRules.ts"
import { recordedShellCommand, shellJobsDirectory } from "./roleShellJobs.ts"

/** The file beside a role's rules holding the words that give its shell its recorded environment. */
const SHELL_ENVIRONMENT_FILE = "shell-environment"
/** Precomputed sandbox scope sidecar validated against the sealed rules digest. */
const SHELL_SCOPE_FILE = "shell-scope.json"

const SHELL_SCOPE_KEYS = ["rulesDigest", "checkoutOnly", "scope", "environment"]
const ENVIRONMENT_SEAL_KEYS = ["size", "ino", "mtimeNs"]
const WRITABLE_SCOPE_KEYS: ReadonlySet<string> = new Set(["writable", "held", "scratch"])
const CHECKOUT_ONLY_SCOPE_KEYS: ReadonlySet<string> = new Set([
  "writable",
  "held",
  "scratch",
  "hidden",
  "readable",
])

/** Seal recording the size and mtime of pre-written `shell-environment` inside `shell-scope.json`. */
interface EnvironmentFileSeal {
  readonly size: number
  readonly ino: string
  readonly mtimeNs: string
}

/** A role's verified rules and where they were read from. */
interface SealedRules {
  readonly file: RoleRulesFile
  readonly path: string
  readonly digest?: string
}

async function readEnvironmentSeal(path: string): Promise<EnvironmentFileSeal | undefined> {
  try {
    const info = await lstat(path, { bigint: true })
    if (!info.isFile() || Number(info.mode % BigInt(PERMISSION_MODULUS)) !== PRIVATE_FILE_MODE) {
      return undefined
    }
    return { size: Number(info.size), ino: String(info.ino), mtimeNs: String(info.mtimeNs) }
  } catch {
    return undefined
  }
}

function validEnvironmentSeal(value: unknown): value is EnvironmentFileSeal | null {
  if (value === null) {
    return true
  }
  return (
    isPlainRecord(value) &&
    hasExactKeys(value, ENVIRONMENT_SEAL_KEYS) &&
    typeof value.size === "number" &&
    Number.isSafeInteger(value.size) &&
    typeof value.ino === "string" &&
    typeof value.mtimeNs === "string"
  )
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
}

function validWritableScope(scope: unknown, checkoutOnly: boolean): scope is ConfinedShellScope {
  if (!isPlainRecord(scope)) {
    return false
  }
  let allowed = WRITABLE_SCOPE_KEYS
  if (checkoutOnly) {
    allowed = CHECKOUT_ONLY_SCOPE_KEYS
  }
  if (!Object.keys(scope).every((key) => allowed.has(key))) {
    return false
  }
  if (!isStringArray(scope.writable)) {
    return false
  }
  if (scope.held !== undefined && !isStringArray(scope.held)) {
    return false
  }
  if (scope.scratch !== undefined && typeof scope.scratch !== "string") {
    return false
  }
  if (!checkoutOnly) {
    return true
  }
  if (!isStringArray(scope.hidden)) {
    return false
  }
  return scope.readable === undefined || isStringArray(scope.readable)
}

/** Pre-writes `shell-environment` at role launch so Bash hook calls avoid rewriting it. */
async function writePreparedShellEnvironment(
  stateDir: string,
  rulesFile: RoleRulesFile,
): Promise<EnvironmentFileSeal | null> {
  if (!allowsShell(rulesFile.rules) || rulesFile.confinement === null) {
    return null
  }
  const path = join(stateDir, SHELL_ENVIRONMENT_FILE)
  const expected = environmentFileContent(rulesFile.environment)
  await writeFileAtomic(path, expected, { mode: PRIVATE_FILE_MODE })
  return (await readEnvironmentSeal(path)) ?? null
}

/** Precomputes and atomically stores `shell-scope.json` when start gates already proved the sandbox. */
async function writeShellScope(
  stateDir: string,
  rulesFile: RoleRulesFile,
  rulesDigest: string,
): Promise<void> {
  if (!allowsShell(rulesFile.rules) || rulesFile.confinement === null) {
    return
  }
  const environment = await writePreparedShellEnvironment(stateDir, rulesFile)
  const checkoutOnly = confinesToCheckout(rulesFile.rules)
  let scope: ConfinedShellScope
  if (checkoutOnly) {
    scope = await checkoutOnlyShellScope(rulesFile.confinement, rulesFile.environment)
  } else {
    ;({ scope } = await roleWritableScope(rulesFile.confinement, rulesFile.environment))
  }
  await writeFileAtomic(
    join(stateDir, SHELL_SCOPE_FILE),
    JSON.stringify({ rulesDigest, checkoutOnly, scope, environment }),
    { mode: PRIVATE_FILE_MODE },
  )
}

interface CachedShellArtifacts<Scope> {
  readonly scope: Scope
  readonly environment: EnvironmentFileSeal | null
}

async function readCachedShellArtifacts(
  sealed: SealedRules,
  checkoutOnly: true,
): Promise<CachedShellArtifacts<CheckoutOnlyShellScope> | undefined>
async function readCachedShellArtifacts(
  sealed: SealedRules,
  checkoutOnly: false,
): Promise<CachedShellArtifacts<ConfinedShellScope> | undefined>
async function readCachedShellArtifacts(
  sealed: SealedRules,
  checkoutOnly: boolean,
): Promise<CachedShellArtifacts<CheckoutOnlyShellScope | ConfinedShellScope> | undefined> {
  if (sealed.digest === undefined) {
    return undefined
  }
  const text = await readBoundedStateFile(
    join(dirname(sealed.path), SHELL_SCOPE_FILE),
    MAX_RULES_FILE_BYTES,
  ).catch(() => undefined)
  if (text === undefined) {
    return undefined
  }
  const parsed = parseJsonText(text)
  if (
    !(
      isPlainRecord(parsed) &&
      hasExactKeys(parsed, SHELL_SCOPE_KEYS) &&
      parsed.rulesDigest === sealed.digest &&
      parsed.checkoutOnly === checkoutOnly &&
      validWritableScope(parsed.scope, checkoutOnly) &&
      validEnvironmentSeal(parsed.environment)
    )
  ) {
    return undefined
  }
  return { scope: parsed.scope, environment: parsed.environment }
}

/**
 * Writes the role's recorded environment where the sandboxed shell's bubblewrap, or on macOS its loader, reads
 * it. When `sealedEnvironment` matches the live file's mode, size, inode, and mtime, returns immediately
 * without reading back file bytes; otherwise checks exact bytes and writes atomically when missing or modified.
 */
async function writeShellEnvironment(
  sealed: SealedRules,
  sealedEnvironment?: EnvironmentFileSeal | null,
): Promise<string> {
  const path = join(dirname(sealed.path), SHELL_ENVIRONMENT_FILE)
  if (sealedEnvironment !== null && sealedEnvironment !== undefined) {
    const live = await readEnvironmentSeal(path)
    if (
      live !== undefined &&
      live.size === sealedEnvironment.size &&
      live.ino === sealedEnvironment.ino &&
      live.mtimeNs === sealedEnvironment.mtimeNs
    ) {
      return path
    }
  }
  const expected = environmentFileContent(sealed.file.environment)
  const expectedBytes = Buffer.byteLength(expected)
  const info = await lstatIfPresent(path).catch(() => undefined)
  if (
    info?.isFile() &&
    info.mode % PERMISSION_MODULUS === PRIVATE_FILE_MODE &&
    info.size === expectedBytes
  ) {
    const existing = await readBoundedStateFile(path, expectedBytes).catch(() => undefined)
    if (existing === expected) {
      return path
    }
  }
  await writeFileAtomic(path, expected, { mode: PRIVATE_FILE_MODE })
  return path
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

async function roleShellCommand(
  given: string,
  sealed: SealedRules,
  confinement: Confinement,
): Promise<string | undefined> {
  const { file } = sealed
  const jobs = shellJobsDirectory(file.environment)
  let command = given
  if (jobs !== undefined) {
    command = recordedShellCommand(given, jobs)
  }
  const masks = await confinementMasks(file.protectedPaths)
  if (confinesToCheckout(file.rules)) {
    const cached = await readCachedShellArtifacts(sealed, true)
    let scope = cached?.scope
    if (scope === undefined) {
      if (!(await checkoutOnlySandboxAvailable(confinement.checkout))) {
        return undefined
      }
      scope = await checkoutOnlyShellScope(confinement, file.environment)
    }
    const environmentFile = await writeShellEnvironment(sealed, cached?.environment)
    return checkoutOnlyCommand(command, BASH_PROGRAM, confinement, {
      ...scope,
      masks,
      environmentFile,
    })
  }
  const cached = await readCachedShellArtifacts(sealed, false)
  let scope = cached?.scope
  if (scope === undefined) {
    if (!(await sandboxAvailable(confinement.checkout))) {
      return undefined
    }
    ;({ scope } = await roleWritableScope(confinement, file.environment))
  }
  const environmentFile = await writeShellEnvironment(sealed, cached?.environment)
  return confinedCommand(command, BASH_PROGRAM, confinement, { ...scope, masks, environmentFile })
}

export {
  roleShellCommand,
  type SealedRules,
  SHELL_ENVIRONMENT_FILE,
  SHELL_SCOPE_FILE,
  writePreparedShellEnvironment,
  writeShellScope,
}
