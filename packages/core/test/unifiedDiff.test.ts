import { expect, test } from "bun:test"
import { diffFiles, diffFileText } from "../src/unifiedDiff.ts"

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
