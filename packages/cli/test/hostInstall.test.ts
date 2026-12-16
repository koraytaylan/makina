/** An install for one host writes that host's entries alone, and Claude Code's load check only when it serves Claude Code. */
import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { pathToFileURL } from "node:url"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { CURRENT_CLAUDE_SNAPSHOT } from "@makina/core/deployedSnapshot.ts"
import { CLAUDE_CODE_PLUGIN_DIRS_KEY } from "@makina/core/externalKeys.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pointerPath } from "../src/pluginEntries.ts"
import { installSnapshot } from "../src/snapshotInstall.ts"
import { ENTRY_MODULES } from "../src/snapshotRuntime.ts"
import { claudePluginErrors } from "../src/snapshotValidate.ts"
import {
  checkout,
  commitRevision,
  deployLeftovers,
  pluginDirs,
  pluginEntries,
  SECOND_REVISION,
  writeSettings,
} from "./pluginSnapshotFixtures.ts"

/** Another plugin folder the user lists, which every install must keep. */
const OTHER_PLUGIN = "/home/you/mods/other"

const fixture = scratchDirectories("makina-host-install-")

/** A load check that must never run: an install for OpenCode alone needs no Claude Code. */
function noClaude(): Promise<readonly string[]> {
  throw new Error("an install for OpenCode alone ran Claude Code's load check")
}

test("an install for OpenCode alone points the entries at the snapshot and never reads, writes or checks with Claude Code", async () => {
  const base = await checkout(fixture)
  const paths = { ...base, validatePlugin: noClaude }
  await writeSettings(paths, Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, OTHER_PLUGIN]]))
  const settings = await readFile(paths.claudeSettings, "utf8")
  const snapshot = await installSnapshot(paths, { host: "opencode" })
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(settings)
  expect((await readdir(paths.entryDir)).toSorted(compareCodeUnits)).toEqual(
    [...ENTRY_MODULES].toSorted(compareCodeUnits),
  )
  expect((await readFile(pointerPath(paths), "utf8")).trim()).toEndWith(snapshot)
  expect(await pathPresent(join(paths.snapshotHome, CURRENT_CLAUDE_SNAPSHOT))).toBe(false)
})

test("an install for OpenCode alone keeps the snapshot Claude Code still names, and its settings as they are", async () => {
  const paths = await checkout(fixture)
  const first = await installSnapshot(paths, { host: "claude" })
  const settings = await readFile(paths.claudeSettings, "utf8")
  await commitRevision(paths.repository, SECOND_REVISION)
  const second = await installSnapshot({ ...paths, validatePlugin: noClaude }, { host: "opencode" })
  expect(second).not.toBe(first)
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(settings)
  expect(await deployLeftovers(paths)).toContain(`snapshots/${first.split("/").at(-1)}`)
})

test("an install for Claude Code alone names the snapshot in the settings and leaves the OpenCode entries exactly as they were", async () => {
  const paths = await checkout(fixture)
  await mkdir(paths.entryDir, { recursive: true })
  const foreign = "export default 'someone else'\n"
  await writeFile(join(paths.entryDir, "index.ts"), foreign)
  const snapshot = await installSnapshot(paths, { host: "claude" })
  expect(await pluginDirs(paths.claudeSettings)).toEqual(pluginEntries(snapshot))
  expect(await readdir(paths.entryDir)).toEqual(["index.ts"])
  expect(await readFile(join(paths.entryDir, "index.ts"), "utf8")).toBe(foreign)
  // OpenCode's pointer is not written; Claude Code's own names the snapshot, for the superseded-session notice.
  expect(await deployLeftovers(paths)).not.toContain("snapshots/current")
  const pointer = await readFile(join(paths.snapshotHome, CURRENT_CLAUDE_SNAPSHOT), "utf8")
  expect(pointer).toBe(`${pathToFileURL(snapshot).href}\n`)
})

test("an install for Claude Code where no claude program is found is refused in plain words and changes nothing", async () => {
  const base = await checkout(fixture)
  await writeSettings(base, Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, OTHER_PLUGIN]]))
  const settings = await readFile(base.claudeSettings, "utf8")
  const paths = {
    ...base,
    validatePlugin: (dir: string) => claudePluginErrors(dir, () => Promise.resolve(undefined)),
  }
  await forEachSequentially(["claude", "all"] as const, async (host) => {
    await expect(installSnapshot(paths, { host })).rejects.toThrow(
      "refused: Claude Code is not installed here (no claude program on PATH), so makina cannot check that it would load",
    )
    expect(await readFile(paths.claudeSettings, "utf8")).toBe(settings)
    expect(await deployLeftovers(paths)).toEqual([])
  })
  expect((await pluginDirs(paths.claudeSettings)).join(delimiter)).toBe(OTHER_PLUGIN)
})
