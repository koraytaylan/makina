/** An uninstall removes what an install wrote for the hosts it names, keeps everything else, and deletes no snapshot. */
import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CURRENT_CLAUDE_SNAPSHOT } from "@makina/core/deployedSnapshot.ts"
import { CLAUDE_CODE_PLUGIN_DIRS_KEY } from "@makina/core/externalKeys.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pointerPath } from "../src/pluginEntries.ts"
import { installSnapshot } from "../src/snapshotInstall.ts"
import { ENTRY_MODULES } from "../src/snapshotRuntime.ts"
import { uninstallHosts } from "../src/uninstall.ts"
import {
  ageSnapshot,
  checkout,
  commitRevision,
  deployLeftovers,
  pluginDirs,
  SECOND_REVISION,
  writeSettings,
} from "./pluginSnapshotFixtures.ts"

/** Another plugin folder the user lists, which every uninstall must keep. */
const OTHER_PLUGIN = "/home/you/mods/other"

const fixture = scratchDirectories("makina-uninstall-")

/** A checkout installed for both hosts beside another plugin folder and another setting. */
async function installedForBoth() {
  const paths = await checkout(fixture)
  await writeSettings(paths, Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, OTHER_PLUGIN]]))
  const snapshot = await installSnapshot(paths)
  return { paths, snapshot }
}

test("an uninstall for Claude Code removes makina's folders from the list, keeps every other entry and setting, and leaves OpenCode installed", async () => {
  const { paths, snapshot } = await installedForBoth()
  const entries = await readFile(join(paths.entryDir, "index.ts"), "utf8")
  const report = await uninstallHosts(paths, "claude")
  expect(report.claudeEntries).toEqual([snapshot, join(snapshot, "packages", "claude-guard")])
  expect(report.openCodeEntries).toEqual([])
  const settings = JSON.parse(await readFile(paths.claudeSettings, "utf8")) as Record<
    string,
    unknown
  >
  expect(settings).toEqual({
    env: Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, OTHER_PLUGIN]]),
    model: "opus",
  })
  expect(await readFile(join(paths.entryDir, "index.ts"), "utf8")).toBe(entries)
  expect(await pathPresent(snapshot)).toBe(true)
  // Claude Code's pointer goes with its entries; OpenCode's still names the snapshot its entries load.
  expect(await pathPresent(join(paths.snapshotHome, CURRENT_CLAUDE_SNAPSHOT))).toBe(false)
  expect(await pathPresent(pointerPath(paths))).toBe(true)
})

test("an uninstall that leaves the list empty removes it, so the environment's list applies again", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, {})
  await installSnapshot(paths, { host: "claude" })
  await uninstallHosts(paths, "claude")
  expect(JSON.parse(await readFile(paths.claudeSettings, "utf8"))).toEqual({
    env: {},
    model: "opus",
  })
})

test("an uninstall for OpenCode removes its entries and pointer, keeps a file of anyone else's and leaves Claude Code installed", async () => {
  const { paths, snapshot } = await installedForBoth()
  const settings = await readFile(paths.claudeSettings, "utf8")
  await writeFile(join(paths.entryDir, "other.ts"), "export default 3\n")
  const report = await uninstallHosts(paths, "opencode")
  expect(report.openCodeEntries).toEqual(ENTRY_MODULES.map((name) => join(paths.entryDir, name)))
  expect(await readdir(paths.entryDir)).toEqual(["other.ts"])
  expect(await pathPresent(pointerPath(paths))).toBe(false)
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(settings)
  expect(await pathPresent(snapshot)).toBe(true)
})

test("an uninstall for both removes every entry and the entry directory, and keeps the snapshot a running session may load until its retention ends", async () => {
  const { paths, snapshot } = await installedForBoth()
  // Even a snapshot installed long ago is renewed when the hosts stop naming it, never deleted at once.
  await ageSnapshot(snapshot)
  await uninstallHosts(paths, "all")
  expect(await pathPresent(paths.entryDir)).toBe(false)
  expect(await pluginDirs(paths.claudeSettings)).toEqual([OTHER_PLUGIN])
  expect(await deployLeftovers(paths)).toEqual([`snapshots/${snapshot.split("/").at(-1)}`])
})

test("an uninstall finds nothing to remove where nothing was installed, and writes nothing", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, OTHER_PLUGIN]]))
  const settings = await readFile(paths.claudeSettings, "utf8")
  await mkdir(paths.entryDir, { recursive: true })
  await writeFile(join(paths.entryDir, "index.ts"), "export default 'someone else'\n")
  expect(await uninstallHosts(paths, "all")).toEqual({ openCodeEntries: [], claudeEntries: [] })
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(settings)
  expect(await readdir(paths.entryDir)).toEqual(["index.ts"])
})

test("an uninstall for Claude Code with settings makina cannot read safely is refused before any entry changes", async () => {
  const { paths } = await installedForBoth()
  const text = `{"env": {"${CLAUDE_CODE_PLUGIN_DIRS_KEY}": ["${OTHER_PLUGIN}"]}}`
  await writeFile(paths.claudeSettings, text)
  const before = await deployLeftovers(paths)
  await expect(uninstallHosts(paths, "all")).rejects.toThrow("that is not a string")
  expect(await readFile(paths.claudeSettings, "utf8")).toBe(text)
  expect(await deployLeftovers(paths)).toEqual(before)
})

test("an uninstall for OpenCode alone with unreadable Claude Code settings removes the entries but prunes nothing, so the snapshot they name stays", async () => {
  const { paths, snapshot } = await installedForBoth()
  await commitRevision(paths.repository, SECOND_REVISION)
  await installSnapshot(paths, { host: "opencode" })
  // Only Claude Code names the first snapshot now, and it looks long installed.
  await ageSnapshot(snapshot)
  await writeFile(paths.claudeSettings, "not json")
  await uninstallHosts(paths, "opencode")
  expect(await pathPresent(join(paths.entryDir, "index.ts"))).toBe(false)
  expect(await pathPresent(snapshot)).toBe(true)
  expect(await readFile(paths.claudeSettings, "utf8")).toBe("not json")
})
