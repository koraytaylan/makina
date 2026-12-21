/** The essential files checked before publishing or reusing a snapshot and by doctor. */
import { constants } from "node:fs"
import { access } from "node:fs/promises"
import { basename, join } from "node:path"
import { SNAPSHOT_RELEASE } from "@makina/core/deployedSnapshot.ts"
import { errorCode } from "@makina/core/errorMessage.ts"
import { lstatIfPresent } from "@makina/core/fsPath.ts"
import { GUARD_PLUGIN_FOLDER, PLUGIN_MANIFEST } from "./claudeSettings.ts"
import { type HostChoice, servesHost } from "./hosts.ts"
import { INSTALL_SCRIPT } from "./releaseSource.ts"
import { NODE_MODULES } from "./snapshotDependencies.ts"

const ENTRY_MODULES = ["index.ts", "tui.ts"] as const
const OPENCODE_PACKAGE = join("packages", "opencode")
const CLAUDE_RUNTIME = [
  PLUGIN_MANIFEST,
  "hooks/hooks.json",
  "packages/claude/src/register.ts",
  "packages/claude/src/relay.ts",
  "packages/claude/src/server.ts",
  "packages/claude/src/attach.ts",
  join(GUARD_PLUGIN_FOLDER, PLUGIN_MANIFEST),
  join(GUARD_PLUGIN_FOLDER, "hooks/hooks.json"),
  join(GUARD_PLUGIN_FOLDER, "hooks/guardRegister.ts"),
]

/** Check the files a host enters through and follow its core workspace link to the actual manifest. */
async function missingRuntimeFile(
  directory: string,
  host: HostChoice = "all",
  snapshotName = basename(directory),
): Promise<string | undefined> {
  const files = [join(NODE_MODULES, "@makina/core/package.json")]
  if (SNAPSHOT_RELEASE.test(snapshotName)) {
    files.push(INSTALL_SCRIPT, "packages/cli/src/main.ts", "packages/cli/package.json")
  }
  if (servesHost(host, "opencode")) {
    files.push(...ENTRY_MODULES.map((entry) => join(OPENCODE_PACKAGE, entry)))
  }
  if (servesHost(host, "claude")) {
    files.push(...CLAUDE_RUNTIME)
  }
  const present = await Promise.all(
    files.map(async (file) => {
      const path = join(directory, file)
      const info = await lstatIfPresent(path)
      if (!info?.isFile() || info.size === 0) {
        return false
      }
      if (file === INSTALL_SCRIPT) {
        try {
          await access(path, constants.X_OK)
        } catch (error) {
          if (errorCode(error) === "EACCES") {
            return false
          }
          throw error
        }
      }
      return true
    }),
  )
  return files.find((_, index) => !present[index])
}

export { ENTRY_MODULES, missingRuntimeFile, OPENCODE_PACKAGE }
