/**
 * Which hosts makina is installed for on this machine, read from what an install writes: its own folders in Claude
 * Code's plugin folder list, and its own plugin entries for OpenCode.
 */
import { errorMessage, refusalOf } from "@makina/core/errorMessage.ts"
import { readPluginDirs } from "./claudeSettings.ts"
import type { HostChoice } from "./hosts.ts"
import { installedEntryKind } from "./pluginEntries.ts"
import { makinaEntryJudge, type SnapshotPaths } from "./snapshotStore.ts"

/** One of makina's own entries in the plugin folder list, and the snapshot directory it lies in, if any. */
interface OwnPluginDir {
  readonly entry: string
  readonly snapshot: string | undefined
}

/**
 * makina's own folders in the Claude Code settings' plugin folder list.
 * @throws {Error} When the settings cannot be read.
 */
async function ownPluginDirs(paths: SnapshotPaths): Promise<OwnPluginDir[]> {
  const read = await readPluginDirs(paths.claudeSettings)
  const judge = await makinaEntryJudge(paths)
  const judged = await Promise.all(read.entries.map(judge))
  return read.entries.flatMap((entry, index) => {
    const judgement = judged[index]
    if (!judgement?.ours) {
      return []
    }
    return [{ entry, snapshot: judgement.snapshot }]
  })
}

/**
 * The hosts makina is installed for, or undefined when it is installed for none.
 * @throws {Error} A refusal when the Claude Code settings cannot be read, so whether Claude Code has makina is unknown.
 */
async function installedHosts(paths: SnapshotPaths): Promise<HostChoice | undefined> {
  let claude: boolean
  try {
    claude = (await ownPluginDirs(paths)).length > 0
  } catch (error) {
    throw new Error(
      refusalOf(
        `${errorMessage(error)}. makina cannot tell which hosts it is installed for, so nothing changed; repair that file, or name the host: makina install opencode`,
      ),
      { cause: error },
    )
  }
  const openCode = (await installedEntryKind(paths)) !== undefined
  if (claude && openCode) {
    return "all"
  }
  if (claude) {
    return "claude"
  }
  if (openCode) {
    return "opencode"
  }
  return undefined
}

export type { OwnPluginDir }
export { installedHosts, ownPluginDirs }
