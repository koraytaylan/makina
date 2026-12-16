/**
 * `makina install` and `makina uninstall`: the host they serve, the change, and a few plain lines saying what changed
 * where and what the person does next. An install with no host named updates the hosts makina is already installed for.
 */
import { CLAUDE_CODE_PLUGIN_DIRS_KEY } from "@makina/core/externalKeys.ts"
import { overriddenListWarning } from "./deploy.ts"
import { chooseHost, type HostQuestionContext } from "./hostQuestion.ts"
import { HOST_NAMES, HOST_PROGRAMS, type HostChoice, servesHost } from "./hosts.ts"
import { installedHosts } from "./installedHosts.ts"
import { updateRelease } from "./localLauncher.ts"
import { installSnapshot } from "./snapshotInstall.ts"
import type { SnapshotSource } from "./snapshotSource.ts"
import type { SnapshotPaths } from "./snapshotStore.ts"
import { uninstallHosts } from "./uninstall.ts"

/** What the install commands need: where makina is installed, what it is installed from, and the host question. */
interface InstallContext extends HostQuestionContext {
  readonly paths: SnapshotPaths
  readonly source: SnapshotSource
  readonly installedRelease?: boolean
  readonly updateOutput?: (text: string) => void
}

/** What a person starts after an install so the host loads makina. */
const NEXT_START: Readonly<Record<HostChoice, string>> = {
  claude: "start a new Claude Code session",
  opencode: "restart OpenCode",
  all: "start a new Claude Code session or restart OpenCode",
}

/** The lines naming each host's program that is not on `PATH`, which loads makina only once it is installed. */
async function missingHostNotes(context: InstallContext, host: HostChoice): Promise<string[]> {
  const programs = HOST_PROGRAMS.filter((program) => servesHost(host, program))
  const found = await Promise.all(programs.map((program) => context.find(program)))
  return programs
    .filter((_, index) => found[index] === undefined)
    .map(
      (program) =>
        `${HOST_NAMES[program]} is not on PATH (no ${program} program); it loads makina once it is installed.`,
    )
}

/** Each choice's hosts as an update names them. */
const UPDATED_HOSTS: Readonly<Record<HostChoice, string>> = {
  claude: HOST_NAMES.claude,
  opencode: HOST_NAMES.opencode,
  all: `${HOST_NAMES.claude} and ${HOST_NAMES.opencode}`,
}

/** The host an install serves, and the lines that say it was chosen because makina is already installed there. */
interface InstallTarget {
  readonly host: HostChoice
  readonly notes: readonly string[]
}

/** The host `words` names; with none named, the hosts makina is installed for, else the person's answer. */
async function installTarget(
  words: readonly string[],
  context: InstallContext,
): Promise<InstallTarget> {
  if (words.length === 0) {
    const installed = await installedHosts(context.paths)
    if (installed !== undefined) {
      let note = `makina was already installed for ${UPDATED_HOSTS[installed]}, so this updates it there.`
      if (installed !== "all") {
        note = `${note} To add the other host, run makina install all.`
      }
      return { host: installed, notes: [note] }
    }
  }
  return { host: await chooseHost("install", words, context), notes: [] }
}

/** `makina install [host]`: installs makina for the target host and returns the lines that report it. */
async function installCommand(
  words: readonly string[],
  context: InstallContext,
  update = false,
): Promise<string[]> {
  const { host, notes } = await installTarget(words, context)
  const { paths } = context
  if (update || context.installedRelease) {
    if (context.updateOutput) {
      for (const note of notes) {
        context.updateOutput(`${note}\n`)
      }
      return updateRelease(paths, host, context.updateOutput)
    }
    return [...notes, ...(await updateRelease(paths, host))]
  }
  const claude = servesHost(host, "claude")
  let warning: string[] = []
  if (claude) {
    warning = await overriddenListWarning(paths)
  }
  const snapshot = await installSnapshot(
    { ...paths, cleanupWarnings: warning },
    { host, source: context.source },
  )
  const lines = [...notes, `Installed makina in ${snapshot}.`]
  if (claude) {
    lines.push(
      `Claude Code: new sessions load it, because ${paths.claudeSettings} names it in ${CLAUDE_CODE_PLUGIN_DIRS_KEY}.`,
    )
  }
  if (servesHost(host, "opencode")) {
    lines.push(`OpenCode: the plugin entries in ${paths.entryDir} load it when OpenCode starts.`)
  }
  return [
    ...lines,
    ...warning,
    ...(await missingHostNotes(context, host)),
    `Next: ${NEXT_START[host]}, then run /makina-init in a repository to set makina up there.`,
  ]
}

/** `makina uninstall [host]`: removes makina from the chosen host and returns the lines that report it. */
async function uninstallCommand(
  words: readonly string[],
  context: InstallContext,
): Promise<string[]> {
  const host = await chooseHost("uninstall", words, context)
  const { paths } = context
  const warnings: string[] = []
  const removed = await uninstallHosts({ ...paths, cleanupWarnings: warnings }, host)
  const lines: string[] = []
  if (servesHost(host, "claude")) {
    lines.push(claudeUninstallLine(paths, removed.claudeEntries))
  }
  if (servesHost(host, "opencode")) {
    lines.push(openCodeUninstallLine(paths, removed.openCodeEntries))
  }
  lines.push(
    `Installed snapshots stay in ${paths.snapshotHome} for two weeks, for sessions still running from them; a later install or uninstall removes them after that.`,
  )
  return [...lines, ...warnings]
}

/** What an uninstall did to the Claude Code settings. */
function claudeUninstallLine(paths: SnapshotPaths, entries: readonly string[]): string {
  if (entries.length === 0) {
    return `Claude Code: ${paths.claudeSettings} named no makina folder, so it is unchanged.`
  }
  return `Claude Code: removed ${entries.join(", ")} from ${CLAUDE_CODE_PLUGIN_DIRS_KEY} in ${paths.claudeSettings}. New sessions do not load makina; a session already running keeps it until it ends.`
}

/** What an uninstall did to the OpenCode plugin entries. */
function openCodeUninstallLine(paths: SnapshotPaths, entries: readonly string[]): string {
  if (entries.length === 0) {
    return `OpenCode: ${paths.entryDir} held no makina plugin entry, so nothing was removed.`
  }
  return `OpenCode: removed ${entries.join(", ")}. OpenCode no longer loads makina once it restarts; a running OpenCode keeps it until then.`
}

export type { InstallContext }
export { installCommand, uninstallCommand }
