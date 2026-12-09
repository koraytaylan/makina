/**
 * Removes makina from the hosts a person names: OpenCode's plugin entries and pointer, and makina's own folders from
 * Claude Code's plugin folder list with the pointer that names them. Every other setting and every other plugin entry stays as it was. No snapshot is
 * deleted at once: a running session keeps loading the snapshot it started from, so each one this unnames is renewed
 * and left to the prune's retention like any snapshot no host names.
 */
import { readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { CURRENT_CLAUDE_SNAPSHOT } from "@makina/core/deployedSnapshot.ts"
import { unlessMissing } from "@makina/core/fsPath.ts"
import { readPluginDirs, readWritablePluginDirs, writePluginDirs } from "./claudeSettings.ts"
import { type HostChoice, servesHost } from "./hosts.ts"
import { pointedSnapshots, removeEntries } from "./pluginEntries.ts"
import {
  makinaEntryJudge,
  pruneSnapshots,
  renewSnapshots,
  type SnapshotPaths,
} from "./snapshotStore.ts"

/** What an uninstall removed: OpenCode's entry files, and the Claude Code plugin folder entries. */
interface UninstallReport {
  readonly openCodeEntries: readonly string[]
  readonly claudeEntries: readonly string[]
}

/**
 * The Claude Code settings' plugin folders, as `readSettings` reads them, split into makina's own and the others, and
 * the snapshots they name.
 */
async function judgedPluginDirs(paths: SnapshotPaths, readSettings = readPluginDirs) {
  const read = await readSettings(paths.claudeSettings)
  const judge = await makinaEntryJudge(paths)
  const judged = await Promise.all(read.entries.map(judge))
  return {
    read,
    ours: read.entries.filter((_, index) => judged[index]?.ours),
    others: read.entries.filter((_, index) => !judged[index]?.ours),
    snapshots: judged.flatMap(({ snapshot }) => snapshot ?? []),
  }
}

/**
 * The snapshots the Claude Code settings name, judged for an uninstall that leaves them as they are: undefined when
 * they cannot be read, so the prune, which must keep those snapshots, is skipped.
 */
async function claudeNamedSnapshots(paths: SnapshotPaths): Promise<string[] | undefined> {
  try {
    return (await judgedPluginDirs(paths)).snapshots
  } catch {
    return undefined
  }
}

/** The snapshots a host this uninstall leaves names; undefined when they cannot be known, which skips the prune. */
function stillNamed(
  paths: SnapshotPaths,
  host: HostChoice,
  pointed: string[],
): Promise<string[] | undefined> {
  if (host === "all") {
    return Promise.resolve([])
  }
  if (host === "claude") {
    return Promise.resolve(pointed)
  }
  return claudeNamedSnapshots(paths)
}

/** The judged settings an uninstall edits, or undefined when it leaves Claude Code alone. */
function settingsToEdit(paths: SnapshotPaths, host: HostChoice) {
  if (!servesHost(host, "claude")) {
    return Promise.resolve(undefined)
  }
  return judgedPluginDirs(paths, readWritablePluginDirs)
}

/**
 * Removes makina from the hosts `host` names. The settings are read and checked before anything changes, so a
 * settings file makina cannot rewrite safely refuses the uninstall with every entry still in place.
 */
async function uninstallHosts(paths: SnapshotPaths, host: HostChoice): Promise<UninstallReport> {
  const settings = await settingsToEdit(paths, host)
  const pointed = await pointedSnapshots(paths)
  const kept = await stillNamed(paths, host, pointed)
  // Renewed before the hosts stop naming them, so a session still running from one keeps it for the retention.
  await renewSnapshots(paths, [...pointed, ...(settings?.snapshots ?? [])])
  let openCodeEntries: string[] = []
  if (servesHost(host, "opencode")) {
    openCodeEntries = await removeEntries(paths)
  }
  if (settings !== undefined && settings.ours.length > 0) {
    await writePluginDirs(settings.read, settings.others)
  }
  if (settings !== undefined) {
    // Claude Code loads no makina any more, so no session of its is superseded by what the pointer named.
    await rm(join(paths.snapshotHome, CURRENT_CLAUDE_SNAPSHOT), { force: true })
  }
  const home = await unlessMissing(readdir(paths.snapshotHome))
  if (kept !== undefined && home !== undefined) {
    await pruneSnapshots(paths, kept)
  }
  return { openCodeEntries, claudeEntries: settings?.ours ?? [] }
}

export { uninstallHosts }
