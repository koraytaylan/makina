import { expect, test } from "bun:test"
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { installSnapshot, pointEntriesLive } from "../scripts/plugin-snapshot.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const fixture = scratchDirectories("makina-plugin-snapshot-")
/** Successive values the server entry module exports in each committed revision. */
const SECOND_REVISION = 2
const THIRD_REVISION = 3

/** A committed checkout with both plugin entry modules and a local dependency directory. */
async function checkout(): Promise<{ repository: string; snapshotHome: string; entryDir: string }> {
  const scratch = await fixture()
  const repository = join(scratch, "repository")
  await mkdir(join(repository, "src"), { recursive: true })
  await mkdir(join(repository, "node_modules", "dependency"), { recursive: true })
  await writeFile(join(repository, ".gitignore"), "/node_modules/\n")
  await writeFile(join(repository, "src", "index.ts"), "export default 1\n")
  await writeFile(join(repository, "src", "tui.ts"), "export default 2\n")
  await initTestRepository(repository)
  await commitAll(repository, "chore: first")
  return {
    repository,
    snapshotHome: join(scratch, "snapshot"),
    entryDir: join(scratch, "entries"),
  }
}

/** Commit one more revision of the server entry module. */
async function commitRevision(repository: string, value: number): Promise<string> {
  await writeFile(join(repository, "src", "index.ts"), `export default ${value}\n`)
  await commitAll(repository, `chore: revision ${value}`)
  return revParse(repository, "HEAD")
}

test("a snapshot pins the plugin entries to the committed tree, never uncommitted edits", async () => {
  const paths = await checkout()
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

test("each refresh loads a new commit under new paths and keeps only it and its predecessor", async () => {
  const paths = await checkout()
  const first = await installSnapshot(paths)
  const second = join(paths.snapshotHome, await commitRevision(paths.repository, SECOND_REVISION))
  expect(await installSnapshot(paths)).toBe(second)
  expect((await readdir(paths.snapshotHome)).toSorted(compareCodeUnits)).toEqual(
    [first, second]
      .map((path) => path.slice(paths.snapshotHome.length + 1))
      .toSorted(compareCodeUnits),
  )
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
  const paths = await checkout()
  await installSnapshot(paths)
  await pointEntriesLive(paths)
  expect(await readFile(join(paths.entryDir, "index.ts"), "utf8")).toContain(
    pathToFileURL(join(paths.repository, "src", "index.ts")).href,
  )
})
