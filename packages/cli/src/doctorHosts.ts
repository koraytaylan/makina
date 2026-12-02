/**
 * The doctor's findings about role sandboxes and hosts: which host programs are on `PATH`, what makina installed for
 * each and from where, and whether any host can run makina at all.
 */
import { errorMessage } from "@makina/core/errorMessage.ts"
import { CLAUDE_CODE_PLUGIN_DIRS_KEY } from "@makina/core/externalKeys.ts"
import type { HostPlatform } from "@makina/core/hostPlatform.ts"
import { readPluginDirs } from "./claudeSettings.ts"
import type { ProgramFinder } from "./hosts.ts"
import { installedEntryKind, pointedSnapshots } from "./pluginEntries.ts"
import { makinaEntryJudge, type SnapshotPaths } from "./snapshotStore.ts"

/** One finding: `ok`, `note` (worth knowing, blocks nothing) or `fix` (blocks a run), and what it says. */
interface DoctorLine {
  readonly mark: "ok" | "note" | "fix"
  readonly text: string
}

/** Whether role shells can be sandboxed here: plainly (OpenCode's optional sandbox) and checkout-only (Claude Code's). */
interface SandboxAnswer {
  readonly plain: boolean
  readonly checkoutOnly: boolean
}

/** One host's finding, and whether that host can run makina. */
interface HostFinding {
  readonly line: DoctorLine
  readonly runs: boolean
}

/** What to do where `platform`'s role sandbox cannot be made: bubblewrap on Linux, Seatbelt on macOS. */
function sandboxAdvice(platform: HostPlatform): string {
  if (platform === "macos") {
    return "On macOS a sandbox cannot be created inside another one: run makina outside any sandbox, and check that /usr/bin/sandbox-exec runs."
  }
  return "On Linux, install bubblewrap and allow unprivileged user namespaces."
}

/** What the sandbox probe found on `platform`, or the reason it could not tell. */
function sandboxLine(sandbox: SandboxAnswer | string, platform: HostPlatform): DoctorLine {
  if (typeof sandbox === "string") {
    return {
      mark: "note",
      text: `Role sandbox: the probe could not tell whether role shells can be sandboxed (${sandbox}); run makina doctor again.`,
    }
  }
  if (sandbox.checkoutOnly) {
    return { mark: "ok", text: "Role sandbox: role shells are sandboxed here." }
  }
  let openCode = "OpenCode role shells run with plain write confinement"
  if (sandbox.plain) {
    openCode = "OpenCode role shells are sandboxed"
  }
  return {
    mark: "note",
    text: `Role sandbox: a role's checkout-only sandbox cannot be made here, so Claude Code roles do not start; ${openCode}. ${sandboxAdvice(platform)}`,
  }
}

/** Where a host program is, as a line reads it. */
function programWhere(program: string, path: string | undefined): string {
  if (path === undefined) {
    return `no ${program} program on PATH`
  }
  return `${program} at ${path}`
}

/** What makina installed for Claude Code: its folders in the settings, or why they could not be read. */
async function claudeInstall(paths: SnapshotPaths): Promise<string[] | string> {
  try {
    const read = await readPluginDirs(paths.claudeSettings)
    const judge = await makinaEntryJudge(paths)
    const judged = await Promise.all(read.entries.map(judge))
    return read.entries.filter((_, index) => judged[index]?.ours)
  } catch (error) {
    return errorMessage(error)
  }
}

/** Claude Code's finding: it runs makina when its program is on `PATH`, makina is listed and roles can be sandboxed. */
async function claudeFinding(
  paths: SnapshotPaths,
  find: ProgramFinder,
  sandbox: SandboxAnswer | string,
): Promise<HostFinding> {
  const program = await find("claude")
  const where = programWhere("claude", program)
  const installed = await claudeInstall(paths)
  if (typeof installed === "string") {
    return { runs: false, line: { mark: "note", text: `Claude Code (${where}): ${installed}.` } }
  }
  if (installed.length === 0) {
    return {
      runs: false,
      line: {
        mark: "note",
        text: `Claude Code (${where}): makina is not installed; run makina install claude.`,
      },
    }
  }
  const from = `loads makina from ${installed.join(", ")}, named in ${CLAUDE_CODE_PLUGIN_DIRS_KEY} of ${paths.claudeSettings}`
  if (program === undefined) {
    return {
      runs: false,
      line: {
        mark: "note",
        text: `Claude Code (${where}) ${from}; install Claude Code to use it.`,
      },
    }
  }
  if (typeof sandbox === "string" || !sandbox.checkoutOnly) {
    return {
      runs: false,
      line: {
        mark: "note",
        text: `Claude Code (${where}) ${from}, but its roles cannot start without the role sandbox.`,
      },
    }
  }
  return { runs: true, line: { mark: "ok", text: `Claude Code (${where}) ${from}.` } }
}

/** OpenCode's finding: it runs makina when its program is on `PATH` and makina's entries are installed. */
async function openCodeFinding(paths: SnapshotPaths, find: ProgramFinder): Promise<HostFinding> {
  const program = await find("opencode")
  const where = programWhere("opencode", program)
  const kind = await installedEntryKind(paths)
  if (kind === undefined) {
    return {
      runs: false,
      line: {
        mark: "note",
        text: `OpenCode (${where}): makina is not installed; run makina install opencode.`,
      },
    }
  }
  let from = `the checkout the live entries in ${paths.entryDir} name`
  if (kind === "snapshot") {
    const [snapshot = "a snapshot that no longer exists"] = await pointedSnapshots(paths)
    from = `${snapshot}, through the entries in ${paths.entryDir}`
  }
  if (program === undefined) {
    return {
      runs: false,
      line: {
        mark: "note",
        text: `OpenCode (${where}) loads makina from ${from}; install OpenCode to use it.`,
      },
    }
  }
  return {
    runs: true,
    line: { mark: "ok", text: `OpenCode (${where}) loads makina from ${from}.` },
  }
}

/** Each host's finding, then a `fix` line when no host can run makina. */
async function hostLines(
  paths: SnapshotPaths,
  find: ProgramFinder,
  sandbox: SandboxAnswer | string,
): Promise<DoctorLine[]> {
  const findings = [await claudeFinding(paths, find, sandbox), await openCodeFinding(paths, find)]
  const lines = findings.map((finding) => finding.line)
  if (findings.some((finding) => finding.runs)) {
    return lines
  }
  return [
    ...lines,
    {
      mark: "fix",
      text: "No host can run makina here yet: run makina install for a host on PATH, installing Claude Code or OpenCode first if neither is.",
    },
  ]
}

export type { DoctorLine, SandboxAnswer }
export { hostLines, sandboxLine }
