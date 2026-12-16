/**
 * The doctor's findings about role sandboxes and hosts: which host programs are on `PATH`, what makina installed for
 * each and from where, and whether any host can run makina at all.
 */
import { join } from "node:path"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { CLAUDE_CODE_PLUGIN_DIRS_KEY } from "@makina/core/externalKeys.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import type { HostPlatform } from "@makina/core/hostPlatform.ts"
import { entryPath, GUARD_PLUGIN_FOLDER } from "./claudeSettings.ts"
import type { ProgramFinder } from "./hosts.ts"
import { type OwnPluginDir, ownPluginDirs } from "./installedHosts.ts"
import { entryKindDetails, installedEntryKind, pointedSnapshots } from "./pluginEntries.ts"
import { ENTRY_MODULES, missingRuntimeFile } from "./snapshotRuntime.ts"
import { markedSnapshot, type SnapshotPaths } from "./snapshotStore.ts"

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
  if (platform === "windows") {
    return "On Windows, install WSL 2 and run makina inside its Linux where bubblewrap is available."
  }
  if (platform === "other") {
    return "Role sandboxes require Linux (with bubblewrap) or macOS (with Seatbelt)."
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
async function claudeInstall(paths: SnapshotPaths): Promise<OwnPluginDir[] | string> {
  try {
    return await ownPluginDirs(paths)
  } catch (error) {
    return errorMessage(error)
  }
}

/** Whether makina's own plugin folder entry is there to load: a snapshot's carries its marker, any other exists. */
function loadable({ entry, snapshot }: OwnPluginDir): Promise<boolean> {
  if (snapshot !== undefined) {
    return markedSnapshot(snapshot)
  }
  return pathPresent(entryPath(entry) ?? entry)
}

async function runtimeProblem(
  snapshot: string,
  host: "claude" | "opencode",
): Promise<string | undefined> {
  const missing = await missingRuntimeFile(snapshot, host)
  if (missing !== undefined) {
    return `${snapshot} lacks a usable ${missing}. Run makina install ${host}.`
  }
  return undefined
}

/** Claude Code's finding: it runs makina when its program is on `PATH`, makina is listed and roles can be sandboxed. */
async function claudeFinding(
  paths: SnapshotPaths,
  find: ProgramFinder,
  sandbox: Promise<SandboxAnswer | string> | SandboxAnswer | string,
): Promise<HostFinding> {
  const [program, installed] = await Promise.all([find("claude"), claudeInstall(paths)])
  const where = programWhere("claude", program)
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
  const present = await Promise.all(installed.map(loadable))
  const gone = installed.filter((_, index) => !present[index]).map(({ entry }) => entry)
  if (gone.length > 0) {
    return {
      runs: false,
      line: {
        mark: "fix",
        text: `Claude Code (${where}): ${CLAUDE_CODE_PLUGIN_DIRS_KEY} of ${paths.claudeSettings} names makina folders that no longer exist (${gone.join(", ")}); run makina install claude.`,
      },
    }
  }
  const resolved = installed.map(({ entry }) => entryPath(entry) ?? entry)
  const hasPairedGuard = resolved.some((dir) => resolved.includes(join(dir, GUARD_PLUGIN_FOLDER)))
  if (!hasPairedGuard) {
    return {
      runs: false,
      line: {
        mark: "fix",
        text: `Claude Code (${where}): ${CLAUDE_CODE_PLUGIN_DIRS_KEY} of ${paths.claudeSettings} is missing part of makina's plugin pair (both makina and ${GUARD_PLUGIN_FOLDER} are required); run makina install claude.`,
      },
    }
  }
  const snapshots = new Set(installed.flatMap(({ snapshot }) => snapshot ?? []))
  const problems = await Promise.all(
    [...snapshots].map((snapshot) => runtimeProblem(snapshot, "claude")),
  )
  const problem = problems.find((issue) => issue !== undefined)
  if (problem) {
    return { runs: false, line: { mark: "fix", text: `Claude Code (${where}): ${problem}` } }
  }
  const from = `loads makina from ${installed.map(({ entry }) => entry).join(", ")}, named in ${CLAUDE_CODE_PLUGIN_DIRS_KEY} of ${paths.claudeSettings}`
  if (program === undefined) {
    return {
      runs: false,
      line: {
        mark: "note",
        text: `Claude Code (${where}) ${from}; install Claude Code to use it.`,
      },
    }
  }
  const resolvedSandbox = await sandbox
  if (typeof resolvedSandbox === "string" || !resolvedSandbox.checkoutOnly) {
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

/**
 * OpenCode's finding: it runs makina when its program is on `PATH` and makina's entries are installed, snapshot entries
 * through a pointer that names a complete snapshot.
 */
async function openCodeFinding(paths: SnapshotPaths, find: ProgramFinder): Promise<HostFinding> {
  const [program, kind] = await Promise.all([find("opencode"), installedEntryKind(paths)])
  const where = programWhere("opencode", program)
  if (kind === undefined) {
    return {
      runs: false,
      line: {
        mark: "note",
        text: `OpenCode (${where}): makina is not installed; run makina install opencode.`,
      },
    }
  }
  if (kind === "partial") {
    const { broken } = await entryKindDetails(paths)
    let detail = ENTRY_MODULES.join(", ")
    if (broken.length > 0) {
      detail = broken.join(", ")
    }
    return {
      runs: false,
      line: {
        mark: "fix",
        text: `OpenCode (${where}): the entries in ${paths.entryDir} are incomplete or mixed (${detail}); run makina install opencode.`,
      },
    }
  }
  let from = `the checkout the live entries in ${paths.entryDir} name`
  if (kind === "snapshot") {
    const [snapshot] = await pointedSnapshots(paths)
    if (snapshot === undefined || !(await markedSnapshot(snapshot))) {
      return {
        runs: false,
        line: {
          mark: "fix",
          text: `OpenCode (${where}): the entries in ${paths.entryDir} name no makina snapshot that exists; run makina install opencode.`,
        },
      }
    }
    const problem = await runtimeProblem(snapshot, "opencode")
    if (problem) {
      return { runs: false, line: { mark: "fix", text: `OpenCode (${where}): ${problem}` } }
    }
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
  sandbox: Promise<SandboxAnswer | string> | SandboxAnswer | string,
): Promise<DoctorLine[]> {
  const findings = await Promise.all([
    claudeFinding(paths, find, sandbox),
    openCodeFinding(paths, find),
  ])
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
