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
import { readWritablePluginDirs, writePluginDirs } from "./claudeSettings.ts"
import { type HostChoice, servesHost } from "./hosts.ts"
import { underInstallGuard } from "./installGuard.ts"
import { pointedSnapshots, removeEntries } from "./pluginEntries.ts"
import {
  claudeNamedSnapshots,
  judgedPluginDirs,
  pruneSnapshots,
  renewSnapshots,
  type SnapshotPaths,
} from "./snapshotStore.ts"

/** What an uninstall removed: OpenCode's entry files, and the Claude Code plugin folder entries. */
interface UninstallReport {
  readonly openCodeEntries: readonly string[]
  readonly claudeEntries: readonly string[]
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
function uninstallHosts(paths: SnapshotPaths, host: HostChoice): Promise<UninstallReport> {
  return underInstallGuard(paths, host, () => removeInstalledHosts(paths, host))
}

async function removeInstalledHosts(
  paths: SnapshotPaths,
  host: HostChoice,
): Promise<UninstallReport> {
  const settings = await settingsToEdit(paths, host)
  const pointed = await pointedSnapshots(paths)
  const kept = await stillNamed(paths, host, pointed)
  // Renewed before the hosts stop naming them, so a session still running from one keeps it for the retention.
  await renewSnapshots(paths, [...pointed, ...(settings?.snapshots ?? [])])
  if (settings !== undefined && settings.ours.length > 0) {
    await writePluginDirs(settings.read, settings.others)
  }
  if (settings !== undefined) {
    // Claude Code loads no makina any more, so no session of its is superseded by what the pointer named.
    await rm(join(paths.snapshotHome, CURRENT_CLAUDE_SNAPSHOT), { force: true })
  }
  let openCodeEntries: string[] = []
  if (servesHost(host, "opencode")) {
    openCodeEntries = await removeEntries(paths)
  }
  const home = await unlessMissing(readdir(paths.snapshotHome))
  if (kept !== undefined && home !== undefined) {
    await pruneSnapshots(paths, kept)
  }
  return { openCodeEntries, claudeEntries: settings?.ours ?? [] }
}

export { uninstallHosts }
