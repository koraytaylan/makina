import { expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { compareCodeUnits } from "../src/compare.ts"
import { gitOk } from "../src/git.ts"
import { diffOmittingLockfiles } from "../src/gitMerge.ts"
import { commitAll } from "../src/gitTree.ts"
import { diffFiles, diffFileText } from "../src/unifiedDiff.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-unified-diff-")

const DIFF = `diff --git a/src/a.rs b/src/a.rs
index 1111111..2222222 100644
--- a/src/a.rs
+++ b/src/a.rs
@@ -3,2 +3,3 @@ fn a() {
 context
+added
--- a removed line that reads like a file name
@@ -40 +41,0 @@
-gone
diff --git a/old.rs b/old.rs
deleted file mode 100644
--- a/old.rs
+++ /dev/null
@@ -1,2 +0,0 @@
-old
-older
diff --git a/art.png b/art.png
Binary files a/art.png and b/art.png differ`

const ADDED_HUNK_START = 3
const ADDED_HUNK_LINES = 3
const REMOVAL_LINE = 41

test("a diff is read as its files, each with its hunks and the new-side lines they cover", () => {
  const files = diffFiles(DIFF)
  expect(files.map((file) => file.path)).toEqual(["src/a.rs", "old.rs", undefined])
  expect(files[0].hunks.map((hunk) => [hunk.newStart, hunk.newCount])).toEqual([
    [ADDED_HUNK_START, ADDED_HUNK_LINES],
    [REMOVAL_LINE, 0],
  ])
  expect(files[2].hunks).toEqual([])
})

test("a changed line that begins like a file name stays a line of its hunk", () => {
  const [file] = diffFiles(DIFF)
  expect(file.path).toBe("src/a.rs")
  expect(file.hunks[0].body).toContain("--- a removed line that reads like a file name")
})

test("the files' texts are the diff, and a file's text holds only the hunks asked for", () => {
  const files = diffFiles(DIFF)
  expect(files.map((read) => diffFileText(read)).join("\n")).toBe(DIFF)
  const [file] = files
  const text = diffFileText(file, [file.hunks[1]])
  expect(text).toContain("+++ b/src/a.rs\n@@ -40 +41,0 @@\n-gone")
  expect(text).not.toContain("+added")
})

test("an empty diff has no files", () => {
  expect(diffFiles("")).toEqual([])
})

/** The lines of one file's part of a diff whose `---` and `+++` lines are `removed` and `added`. */
function fileDiff(removed: string, added: string): string {
  return [
    "diff --git a/x b/x",
    `--- ${removed}`,
    `+++ ${added}`,
    "@@ -1 +1 @@",
    "-old",
    "+new",
  ].join("\n")
}

/** The name `diffFiles` reads for a file whose `---` and `+++` lines are `removed` and `added`. */
function pathOf(removed: string, added: string): string | undefined {
  return diffFiles(fileDiff(removed, added))[0]?.path
}

test("the TAB Git writes after a name that holds a space is not part of the name", () => {
  expect(pathOf("a/src/with space.ts\t", "b/src/with space.ts\t")).toBe("src/with space.ts")
})

test("a name Git wrote in C quotes is read as the file's real name", () => {
  // Octal escapes are the bytes of the name in UTF-8.
  const quoted = String.raw`src/gr\303\266\303\237e.ts`
  expect(pathOf(`"a/${quoted}"`, `"b/${quoted}"`)).toBe("src/größe.ts")
  // A name may start with U+FEFF, which is part of it.
  expect(pathOf(String.raw`"a/\357\273\277marked.ts"`, String.raw`"b/\357\273\277marked.ts"`)).toBe(
    "\uFEFFmarked.ts",
  )
  const escaped = String.raw`src/quo\"te \\x\there.ts`
  expect(pathOf(`"a/${escaped}"\t`, `"b/${escaped}"\t`)).toBe('src/quo"te \\x\there.ts')
})

test("a deleted file whose name Git quoted keeps its old name", () => {
  expect(pathOf(String.raw`"a/src/back\\slash.ts"`, "/dev/null")).toBe("src/back\\slash.ts")
})

test.each([
  ["an escape Git never writes", String.raw`"b/src/\q.ts"`],
  ["an octal escape cut short", String.raw`"b/src/\30.ts"`],
  ["a missing closing quote", '"b/src/open.ts'],
  ["bytes that are not UTF-8", String.raw`"b/src/\377.ts"`],
])("a quoted name with %s names no file, so its hunks are shown to every scope", (_case, added) => {
  const [file] = diffFiles(fileDiff("a/src/plain.ts", added))
  expect(file.path).toBeUndefined()
  expect(file.hunks).toHaveLength(1)
})

/** The files of the real-Git fixture: a name with a space, one outside ASCII, and one Git escapes in any setting. */
const SPACED = "docs/my file.md"
const NON_ASCII = "src/straße.ts"
const ESCAPED = 'src/quo"te \\x.ts'
const REMOVED = "src/gone\there.ts"

test("the names real Git writes for unusual files are read back as those files, whatever core.quotePath says", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await mkdir(join(root, "docs"))
  await mkdir(join(root, "src"))
  const names = [SPACED, NON_ASCII, ESCAPED, REMOVED]
  await Promise.all(names.map((name) => writeFile(join(root, name), "before\n")))
  const base = await commitAll(root, "test: the files before the change")
  await Promise.all(
    [SPACED, NON_ASCII, ESCAPED].map((name) => writeFile(join(root, name), "after\n")),
  )
  await rm(join(root, REMOVED))
  const head = await commitAll(root, "test: the change")
  const changed = async () =>
    diffFiles(await diffOmittingLockfiles(root, base, head))
      .map((file) => file.path ?? "")
      .sort(compareCodeUnits)
  expect(await changed()).toEqual([...names].sort(compareCodeUnits))
  await gitOk(root, ["config", "core.quotePath", "false"])
  expect(await changed()).toEqual([...names].sort(compareCodeUnits))
})
