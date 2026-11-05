import { expect, test } from "bun:test"
import { lstat, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { installSnapshot, pointEntriesLive } from "../scripts/plugin-snapshot.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { revParse } from "../src/gitRepository.ts"
import { scratchDirectories } from "./execution.ts"
import {
  ageSnapshot,
  checkout,
  commitRevision,
  SECOND_REVISION,
  THIRD_REVISION,
} from "./pluginSnapshotFixtures.ts"

const fixture = scratchDirectories("makina-plugin-snapshot-")

test("a snapshot pins the plugin entries to the committed tree, never uncommitted edits", async () => {
  const paths = await checkout(fixture)
  const commit = await revParse(paths.repository, "HEAD")
  await writeFile(join(paths.repository, "src", "index.ts"), "export default 'half-written'\n")
  const snapshot = await installSnapshot(paths)
  expect(snapshot).toBe(join(paths.snapshotHome, commit))
  expect(await readFile(join(snapshot, "src", "index.ts"), "utf8")).toBe("export default 1\n")
  expect(await readFile(join(paths.entryDir, "index.ts"), "utf8")).toContain(
    pathToFileURL(join(snapshot, "src", "index.ts")).href,
  )
  expect(await readFile(join(paths.entryDir, "tui.ts"), "utf8")).toContain(
    pathToFileURL(join(snapshot, "src", "tui.ts")).href,
  )
  // The copy is a real file and the dependencies are the checkout's own, linked.
  expect((await lstat(join(snapshot, "src", "index.ts"))).isSymbolicLink()).toBe(false)
  expect((await lstat(join(snapshot, "node_modules"))).isSymbolicLink()).toBe(true)
  expect(await readdir(join(snapshot, "node_modules"))).toEqual(["dependency"])
})

test("each refresh loads a new commit under new paths, and keeps an older one only while a host names it or it is recent", async () => {
  const paths = await checkout(fixture)
  const first = await installSnapshot(paths)
  const second = join(paths.snapshotHome, await commitRevision(paths.repository, SECOND_REVISION))
  expect(await installSnapshot(paths)).toBe(second)
  expect((await readdir(paths.snapshotHome)).toSorted(compareCodeUnits)).toEqual(
    [first, second]
      .map((path) => path.slice(paths.snapshotHome.length + 1))
      .toSorted(compareCodeUnits),
  )
  // Past the retention, the first snapshot is kept only while a host still names it.
  await ageSnapshot(first)
  const third = join(paths.snapshotHome, await commitRevision(paths.repository, THIRD_REVISION))
  expect(await installSnapshot(paths)).toBe(third)
  expect((await readdir(paths.snapshotHome)).toSorted(compareCodeUnits)).toEqual(
    [second, third]
      .map((path) => path.slice(paths.snapshotHome.length + 1))
      .toSorted(compareCodeUnits),
  )
  expect(await readFile(join(third, "src", "index.ts"), "utf8")).toBe("export default 3\n")
  // Refreshing an unchanged commit reuses its snapshot instead of rebuilding it.
  expect(await installSnapshot(paths)).toBe(third)
})

test("live entries point back at the checkout's own source", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  await pointEntriesLive(paths)
  expect(await readFile(join(paths.entryDir, "index.ts"), "utf8")).toContain(
    pathToFileURL(join(paths.repository, "src", "index.ts")).href,
  )
})
