import { describe, expect, test } from "bun:test"
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  existingCanonicalEntries,
  existingCanonicalPaths,
  presentPaths,
} from "../src/existingPaths.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-existing-paths-")

describe("existing canonical path lookups", () => {
  test("an entry reports the canonical path and its stats once, a link to a directory collapsing into it", async () => {
    const root = await realpath(await scratch())
    const directory = join(root, "dir")
    const file = join(root, "file")
    await mkdir(directory)
    await writeFile(file, "x")
    const link = join(root, "link")
    await symlink(directory, link)
    const entries = await existingCanonicalEntries([directory, link, file, join(root, "missing")])
    expect(entries.map(({ path }) => path)).toEqual([directory, file])
    expect(entries.map(({ stats }) => stats.isDirectory())).toEqual([true, false])
  })

  test("the path lookup is the entries' paths, and presentPaths keeps a dangling link as given", async () => {
    const root = await realpath(await scratch())
    const link = join(root, "dangling")
    await symlink(join(root, "absent"), link)
    expect(await existingCanonicalPaths([link, join(root, "absent")])).toEqual([])
    expect(await presentPaths([link, join(root, "absent")])).toEqual([link])
  })
})
