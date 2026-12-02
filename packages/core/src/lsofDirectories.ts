/**
 * The working directory of every process of this user on macOS, which has no `/proc`: `lsof` reads each one from
 * the kernel, a removed directory under the path it had. `lsof` escapes a name it prints: a backslash doubled, a
 * control character in `\n` or `^X` form, a byte past ASCII as `\xNN`. A directory is compared with those names
 * only when it is plain printable ASCII without `\` and `^`: then a printed name starts with it exactly when the
 * real one does. Any other directory, and any `lsof` answer that fails or does not parse, is refused, never
 * guessed.
 */

import process from "node:process"
import { excerpt } from "./excerpt.ts"
import { LC_ALL_KEY } from "./externalKeys.ts"
import { type ProgramRun, runProgram } from "./runProgram.ts"

const LSOF_PROGRAM = "/usr/sbin/lsof"
/** C locale, so `lsof` escapes every byte past ASCII the same way. */
const LSOF_ENVIRONMENT: Readonly<Record<string, string>> = { [LC_ALL_KEY]: "C" }
const LSOF_TIMEOUT_MS = 30_000
/** Bound on the listing: a few hundred bytes per process for many thousand processes. */
const MAX_LSOF_BYTES = 16_777_216
/** Bound on the `lsof` diagnostics a refusal quotes. */
const MAX_LSOF_DIAGNOSTIC_CHARACTERS = 300
/** One field line of `lsof -F pn`: its one-letter name, then its value. */
const LSOF_FIELD = /^(?<name>[pfn])(?<value>.*)$/u
const ALL_DIGITS = /^\d+$/u
/** Printable ASCII without `\` and `^`, the only characters `lsof` prints as themselves and never in an escape. */
const PLAIN_LSOF_PATH = /^[ -[\]_-~]*$/u

/** Whether `lsof` prints `path` exactly as it is, so a printed name can be compared with it. */
function isPlainLsofPath(path: string): boolean {
  return PLAIN_LSOF_PATH.test(path)
}

/**
 * The working directory of each pid in an `lsof -F pn` listing of `cwd` descriptors, or undefined when a line
 * does not parse: a name before any pid, a pid that is not digits, or a field `-F pn` never prints.
 */
function parseLsofDirectories(text: string): Map<number, string> | undefined {
  const directories = new Map<number, string>()
  let pid: number | undefined
  const lines = text.split("\n").filter((line) => line !== "")
  const unread = lines.find((line) => {
    const field = LSOF_FIELD.exec(line)?.groups
    if (field?.name === "p" && ALL_DIGITS.test(field.value ?? "")) {
      pid = Number(field.value)
      return false
    }
    if (field?.name === "n" && pid !== undefined) {
      directories.set(pid, field.value ?? "")
      return false
    }
    return field?.name !== "f"
  })
  if (unread !== undefined) {
    return undefined
  }
  return directories
}

/** The working directories an `lsof` run listed; a run that failed or printed what does not parse throws. */
function lsofRunDirectories(run: ProgramRun): Map<number, string> {
  if (run.ended === "failed") {
    throw new Error(`the working directories could not be listed: ${run.reason}`)
  }
  // lsof itself always has a working directory, so a listing that found none failed.
  if (run.code !== 0) {
    const diagnostic = excerpt(run.stderr.trim(), MAX_LSOF_DIAGNOSTIC_CHARACTERS)
    throw new Error(
      `the working directories could not be listed: lsof exited ${run.code}: ${diagnostic}`,
    )
  }
  const directories = parseLsofDirectories(run.stdout)
  if (directories === undefined) {
    throw new Error("the working directories lsof listed cannot be read")
  }
  return directories
}

/** The working directory of each live process of this user, as `lsof` prints it. */
async function workingDirectories(): Promise<Map<number, string>> {
  const uid = process.getuid?.()
  if (uid === undefined) {
    throw new Error("this system names no user whose processes lsof could list")
  }
  const run = await runProgram(
    LSOF_PROGRAM,
    ["-a", "-d", "cwd", "-u", String(uid), "-F", "pn", "-n", "-P", "-w"],
    { variables: LSOF_ENVIRONMENT, timeoutMs: LSOF_TIMEOUT_MS, maxBytes: MAX_LSOF_BYTES },
  )
  return lsofRunDirectories(run)
}

export { isPlainLsofPath, lsofRunDirectories, parseLsofDirectories, workingDirectories }
