import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import process from "node:process"
import { canonicalPath, canonicalPathSync } from "../src/fsCanonicalPath.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-fs-canonical-")

/**
 * One path named in a tree and where a write through it lands. Every path is relative to the tree's root; a
 * link target that starts with a separator is read from that root. `made` lists the directories made after
 * the path is resolved and before the write, so the path is resolved while they are still missing.
 */
interface Landing {
  links?: readonly (readonly [link: string, target: string])[]
  named: string
  made?: readonly string[]
  lands: string
}

const LANDINGS: readonly (readonly [string, Landing])[] = [
  [
    "a dangling link whose target steps back out of a linked directory",
    {
      links: [["checkout/d", "linkdir/../planted"]],
      named: "checkout/d",
      lands: "outside/planted",
    },
  ],
  [
    "a dangling link named through a linked directory",
    {
      links: [["outside/dir/dangling", "../secret/new"]],
      named: "checkout/linkdir/dangling",
      lands: "outside/secret/new",
    },
  ],
  [
    "a dangling link whose absolute target steps back out of a linked directory",
    {
      links: [["checkout/d", "/checkout/linkdir/../planted"]],
      named: "checkout/d",
      lands: "outside/planted",
    },
  ],
  [
    "a dangling link whose target holds `.` segments and a doubled separator",
    {
      links: [["checkout/d", "./linkdir/.//../planted"]],
      named: "checkout/d",
      lands: "outside/planted",
    },
  ],
  [
    "a file named below a dangling link whose target ends in a separator",
    {
      links: [["checkout/d", "linkdir/../made/"]],
      named: "checkout/d/file",
      made: ["outside/made"],
      lands: "outside/made/file",
    },
  ],
  [
    "a chain of dangling links, each read from where the one before it led",
    {
      links: [
        ["checkout/first", "linkdir/../second"],
        ["outside/second", "dir/../landed"],
        ["checkout/second", "decoy"],
      ],
      named: "checkout/first",
      lands: "outside/landed",
    },
  ],
  [
    "a missing file named by stepping back out of a linked directory",
    { named: "checkout/linkdir/../planted", lands: "outside/planted" },
  ],
  [
    "an existing file named by stepping back out of a linked directory",
    { named: "checkout/linkdir/../existing", lands: "outside/existing" },
  ],
  [
    "`..` among missing segments, taken as text since nothing below a missing directory is a link",
    {
      named: "checkout/missing/sub/../x",
      made: ["checkout/missing/sub"],
      lands: "checkout/missing/x",
    },
  ],
  [
    "a linked directory named after missing segments that `..` stepped back out of",
    {
      named: "checkout/missing/../linkdir/../planted",
      made: ["checkout/missing"],
      lands: "outside/planted",
    },
  ],
]

/** A link's target as it is written: one that starts with a separator is read from the tree's root. */
function targetIn(root: string, target: string): string {
  if (target.startsWith(sep)) {
    return `${root}${target}`
  }
  return target
}

/**
 * The tree every landing starts from, with the scenario's own links: a checkout whose `linkdir` names a
 * directory outside it, and a file `existing` both inside and outside the checkout.
 */
async function landingTree(links: Landing["links"] = []): Promise<string> {
  const root = await realpath(await scratch())
  await mkdir(join(root, "checkout"))
  await mkdir(join(root, "outside", "dir"), { recursive: true })
  await mkdir(join(root, "outside", "secret"))
  await writeFile(join(root, "checkout", "existing"), "inside")
  await writeFile(join(root, "outside", "existing"), "outside")
  await symlink(join(root, "outside", "dir"), join(root, "checkout", "linkdir"))
  await Promise.all(
    links.map(([link, target]) => symlink(targetIn(root, target), join(root, link))),
  )
  return root
}

/** Every regular file under `directory`, found without following a link. */
async function regularFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const found = await Promise.all(
    entries.map((entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        return regularFiles(path)
      }
      if (entry.isFile()) {
        return [path]
      }
      return []
    }),
  )
  return found.flat()
}

/** Where a write through `named` lands: every regular file of the tree that holds what was written. */
async function landings(root: string, named: string): Promise<string[]> {
  const written = `written through ${named}`
  await writeFile(named, written)
  const files = await regularFiles(root)
  const contents = await Promise.all(files.map((file) => readFile(file, "utf8")))
  return files.filter((_file, index) => contents[index] === written)
}

test.each(LANDINGS)(
  "canonicalPath answers where a write lands for %s",
  async (_title, scenario) => {
    const root = await landingTree(scenario.links)
    const named = `${root}${sep}${scenario.named}`
    const expected = join(root, scenario.lands)
    expect(await canonicalPath(named)).toBe(expected)
    expect(canonicalPathSync(named)).toBe(expected)
    await Promise.all(
      (scenario.made ?? []).map((directory) => mkdir(join(root, directory), { recursive: true })),
    )
    expect(await landings(root, named)).toEqual([expected])
  },
)

test("canonicalPath reads a relative path from the working directory, as a write does", async () => {
  const root = await landingTree([["checkout/d", "linkdir/../planted"]])
  const named = relative(process.cwd(), `${root}${sep}checkout${sep}d`)
  const expected = join(root, "outside", "planted")
  expect(await canonicalPath(named)).toBe(expected)
  expect(canonicalPathSync(named)).toBe(expected)
  expect(await landings(root, named)).toEqual([expected])
})
