import { expect, test } from "bun:test"
import { lstat, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { installSnapshot, pointEntriesLive } from "../scripts/plugin-snapshot.ts"
import { scratchDirectories } from "./execution.ts"

const REPOSITORY = resolve(import.meta.dir, "..")
const fixture = scratchDirectories("makina-plugin-snapshot-")

test("a snapshot pins the plugin entries to a copy whose dependencies still resolve", async () => {
  const scratch = await fixture()
  const paths = {
    repository: REPOSITORY,
    snapshotHome: join(scratch, "snapshot"),
    entryDir: join(scratch, "entries"),
  }
  await installSnapshot(paths)
  const snapshotEntry = pathToFileURL(join(paths.snapshotHome, "src", "index.ts")).href
  expect(await readFile(join(paths.entryDir, "index.ts"), "utf8")).toContain(snapshotEntry)
  expect(await readFile(join(paths.entryDir, "tui.ts"), "utf8")).toContain(
    pathToFileURL(join(paths.snapshotHome, "src", "tui.ts")).href,
  )
  // The copy is a real file, so later checkout edits cannot reach it without a refresh.
  expect((await lstat(join(paths.snapshotHome, "src", "index.ts"))).isSymbolicLink()).toBe(false)
  expect((await lstat(join(paths.snapshotHome, "node_modules"))).isSymbolicLink()).toBe(true)
  // The copy resolves its dependencies through the linked node_modules, without loading its modules.
  const dependency = Bun.resolveSync("@opencode/plugin", join(paths.snapshotHome, "src"))
  expect(dependency.startsWith(join(paths.repository, "node_modules"))).toBe(true)
  await pointEntriesLive(paths)
  expect(await readFile(join(paths.entryDir, "index.ts"), "utf8")).toContain(
    pathToFileURL(join(REPOSITORY, "src", "index.ts")).href,
  )
})
