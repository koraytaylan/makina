/**
 * Process facts the role-process tests read, on each system that has them: Linux through `/proc`, macOS through
 * `ps` (the reader the host itself uses). The command that starts a program in a new session is
 * `@makina/core/test/newSession.ts`.
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { errorCode } from "@makina/core/errorMessage.ts"
import { hasLinuxKernel, hostPlatform } from "@makina/core/hostPlatform.ts"
import { PROC_ROOT, statProcessGroup } from "../src/roleProcessIdentity.ts"
import { readPsRecord } from "../src/roleProcessPs.ts"

/** Whether this system is read through `/proc`. */
const READS_PROC = hasLinuxKernel(hostPlatform())

/** The `/proc/<pid>/stat` text of `pid`, or undefined when no process has it. */
function procStat(pid: number): string | undefined {
  try {
    return readFileSync(join(PROC_ROOT, String(pid), "stat"), "utf8")
  } catch (error) {
    // A pid with no process has no stat file; one reaped while it is read fails the read with ESRCH.
    if (["ENOENT", "ESRCH"].includes(errorCode(error))) {
      return undefined
    }
    throw error
  }
}

/** The process group of `pid`, or undefined when no process has it. */
async function processGroupOf(pid: number): Promise<number | undefined> {
  if (READS_PROC) {
    const group = statProcessGroup(procStat(pid) ?? "")
    if (group === undefined) {
      return undefined
    }
    return Number(group)
  }
  return (await readPsRecord(pid))?.processGroup
}

/** Whether `pid` is a zombie; a pid with no process is not one. */
async function isZombie(pid: number): Promise<boolean> {
  if (READS_PROC) {
    const stat = procStat(pid)
    return stat?.slice(stat.lastIndexOf(")") + 2).startsWith("Z") === true
  }
  return (await readPsRecord(pid))?.zombie === true
}

/** The command line a process identity gives for `words`: NUL-separated from `/proc`, space-separated from `ps`. */
function identityCommandLine(words: readonly string[]): string {
  if (READS_PROC) {
    return words.join("\u0000")
  }
  return words.join(" ")
}

export { identityCommandLine, isZombie, processGroupOf }
