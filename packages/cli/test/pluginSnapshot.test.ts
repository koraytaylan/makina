import { expect, test } from "bun:test"
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { SNAPSHOT_POINTERS } from "@makina/core/deployedSnapshot.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { NODE_MODULES } from "../src/snapshotDependencies.ts"
import { installSnapshot, pointEntriesLive } from "../src/snapshotInstall.ts"
import { OPENCODE_PACKAGE } from "../src/snapshotRuntime.ts"
import {
  ageSnapshot,
  checkout,
  commitRevision,
  deployLeftovers,
  SECOND_REVISION,
  THIRD_REVISION,
  WORKSPACE_PACKAGE,
} from "./pluginSnapshotFixtures.ts"

const fixture = scratchDirectories("makina-plugin-snapshot-")

test("a snapshot pins the plugin entries to the committed tree, never uncommitted edits", async () => {
  const paths = await checkout(fixture)
  const commit = await revParse(paths.repository, "HEAD")
  await writeFile(
    join(paths.repository, OPENCODE_PACKAGE, "index.ts"),
    "export default 'half-written'\n",
  )
  const snapshot = await installSnapshot(paths)
  expect(snapshot).toBe(join(paths.snapshotHome, commit))
  expect(await readFile(join(snapshot, OPENCODE_PACKAGE, "index.ts"), "utf8")).toBe(
    "export default 1\n",
  )
  // The entries name the pointer, and the pointer names the snapshot, so the
  // entries themselves never change and the host has nothing to reload.
  expect(await readFile(join(paths.entryDir, "index.ts"), "utf8")).toContain(
    join(paths.snapshotHome, "current"),
  )
  expect(await readFile(join(paths.snapshotHome, "current"), "utf8")).toBe(
    `${pathToFileURL(snapshot).href}\n`,
  )
  // The copy is a real file, and the snapshot's dependency directory is its own: a dependency is the checkout's,
  // linked, and a workspace package is the snapshot's, so no module of the snapshot loads the working tree.
  expect((await lstat(join(snapshot, OPENCODE_PACKAGE, "index.ts"))).isSymbolicLink()).toBe(false)
  const modules = join(snapshot, NODE_MODULES)
  expect((await lstat(modules)).isDirectory()).toBe(true)
  expect((await readdir(modules)).toSorted(compareCodeUnits)).toEqual(["@makina", "dependency"])
  expect(await readlink(join(modules, "dependency"))).toBe(
    join(paths.repository, NODE_MODULES, "dependency"),
  )
  expect((await lstat(join(modules, "@makina"))).isDirectory()).toBe(true)
  const workspace = join(modules, WORKSPACE_PACKAGE)
  expect(await readlink(workspace)).toBe(join("..", "..", OPENCODE_PACKAGE))
  expect(await realpath(workspace)).toBe(await realpath(join(snapshot, OPENCODE_PACKAGE)))
})

test("a second deploy leaves the entries untouched, so the host never reloads the plugin", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  const before = await stat(join(paths.entryDir, "index.ts"))
  await commitRevision(paths.repository, SECOND_REVISION)
  await installSnapshot(paths)
  const after = await stat(join(paths.entryDir, "index.ts"))
  expect(after.mtimeMs).toBe(before.mtimeMs)
})

test("each refresh loads a new commit under new paths, and keeps an older one only while a host names it or it is recent", async () => {
  const paths = await checkout(fixture)
  const first = await installSnapshot(paths)
  const second = join(paths.snapshotHome, await commitRevision(paths.repository, SECOND_REVISION))
  expect(await installSnapshot(paths)).toBe(second)
  expect((await readdir(paths.snapshotHome)).toSorted(compareCodeUnits)).toEqual(
    [first, second]
      .map((path) => path.slice(paths.snapshotHome.length + 1))
      .concat(SNAPSHOT_POINTERS)
      .toSorted(compareCodeUnits),
  )
  // Past the retention, the first snapshot is kept only while a host still names it.
  await ageSnapshot(first)
  const third = join(paths.snapshotHome, await commitRevision(paths.repository, THIRD_REVISION))
  expect(await installSnapshot(paths)).toBe(third)
  expect((await readdir(paths.snapshotHome)).toSorted(compareCodeUnits)).toEqual(
    [second, third]
      .map((path) => path.slice(paths.snapshotHome.length + 1))
      .concat(SNAPSHOT_POINTERS)
      .toSorted(compareCodeUnits),
  )
  expect(await readFile(join(third, OPENCODE_PACKAGE, "index.ts"), "utf8")).toBe(
    "export default 3\n",
  )
  // Refreshing an unchanged commit reuses its snapshot instead of rebuilding it.
  expect(await installSnapshot(paths)).toBe(third)
})

test("live entries point back at the checkout's own OpenCode package", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  await pointEntriesLive(paths)
  expect(await readFile(join(paths.entryDir, "index.ts"), "utf8")).toContain(
    pathToFileURL(join(paths.repository, OPENCODE_PACKAGE, "index.ts")).href,
  )
})

test("a snapshot entry loads the OpenCode package's entry module of the snapshot the pointer names", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  const entry = (await import(join(paths.entryDir, "index.ts"))) as { default: unknown }
  expect(entry.default).toBe(1)
})

test("an unrelated directory at the exact snapshot destination is left intact", async () => {
  const paths = await checkout(fixture)
  const name = await revParse(paths.repository, "HEAD")
  const target = join(paths.snapshotHome, name)
  await mkdir(target, { recursive: true })
  await writeFile(join(target, "important"), "keep")
  await expect(installSnapshot(paths)).rejects.toThrow(
    `Cannot identify ${target} as a Makina snapshot`,
  )
  expect(await readFile(join(target, "important"), "utf8")).toBe("keep")
  expect(await deployLeftovers(paths)).toEqual([`snapshots/${name}`])
})
