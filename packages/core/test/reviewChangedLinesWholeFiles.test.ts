import { expect, test } from "bun:test"
import { chmod, mkdir, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { diffOmittingLockfiles } from "../src/gitMerge.ts"
import { commitAll } from "../src/gitTree.ts"
import { taskScopePacket } from "../src/promptsIntegration.ts"
import {
  atChangedCode,
  changedLinesOf,
  needsCrossCuttingReview,
  touchedScopes,
} from "../src/reviewChangedLines.ts"
import { settleLaterFindings } from "../src/taskReviewLedger.ts"
import {
  CROSS_CUTTING_SCOPE_ID,
  MAX_SCOPE_CHANGED_LINES,
  taskReviewScopes,
} from "../src/taskReviewScopes.ts"
import type { Finding } from "../src/types.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { input } from "./promptsFixture.ts"

const scratch = scratchDirectories("makina-review-changed-whole-")

const EXECUTABLE_MODE = 0o755
const BINARY_BEFORE = Buffer.from([0, 1, 2, 0])
const BINARY_AFTER = Buffer.from([0, 2, 1, 0])
const MOVED_TEXT = "one\ntwo\nthree\n"
const SCOPE_END = 40

/** The files of the fixture, by what the change does to each without changing a line of text. */
const MODE_CHANGED = 'src/quo"te run.sh'
const BINARY = "docs/my art.bin"
const MOVED_FROM = "src/moved-from.ts"
const MOVED_TO = "src/moved-to.ts"
const EMPTY_NEW = "src/empty.ts"
const UNTOUCHED = "src/untouched.ts"

function defect(title: string, file: string): Finding {
  return { title, severity: "major", file }
}

/** The diff real Git writes for a change that changes no line of any file. */
async function hunklessDiff(): Promise<string> {
  const root = await scratch()
  await initTestRepository(root)
  await mkdir(join(root, "docs"))
  await mkdir(join(root, "src"))
  await writeFile(join(root, MODE_CHANGED), "#!/bin/sh\n")
  await writeFile(join(root, BINARY), BINARY_BEFORE)
  await writeFile(join(root, MOVED_FROM), MOVED_TEXT)
  await writeFile(join(root, UNTOUCHED), MOVED_TEXT)
  const base = await commitAll(root, "test: the files before the change")
  await chmod(join(root, MODE_CHANGED), EXECUTABLE_MODE)
  await writeFile(join(root, BINARY), BINARY_AFTER)
  await rename(join(root, MOVED_FROM), join(root, MOVED_TO))
  await writeFile(join(root, EMPTY_NEW), "")
  const head = await commitAll(root, "test: a change with no changed line")
  return diffOmittingLockfiles(root, base, head)
}

test("the fixture's change gives no file a hunk", async () => {
  const diff = await hunklessDiff()
  expect(diff).toContain("new mode 100755")
  expect(diff).toContain("Binary files")
  expect(diff).toContain(`rename to ${MOVED_TO}`)
  expect(diff).toContain("new file mode")
  expect(diff).not.toContain("@@")
})

test("a split review assigns standalone changes without lines even alongside just one later range", async () => {
  const changes = await hunklessDiff()
  const count = MAX_SCOPE_CHANGED_LINES + 1
  const diff = `${changes}\ndiff --git a/text b/text\n--- a/text\n+++ b/text\n@@ -0,0 +1,${count} @@\n${"+added\n".repeat(count)}`
  const scopes = taskReviewScopes(diff)
  expect(scopes.length).toBeGreaterThan(1)
  const ledger = [defect("open", "text:1")]
  const single = scopes.slice(0, 1)
  expect(needsCrossCuttingReview(single, ledger, changes)).toBe(true)
  expect(needsCrossCuttingReview(single, ledger, "")).toBe(false)
  const hunk = "--- a/text\n+++ b/text\n@@ -1 +1 @@\n-old\n+new"
  expect(needsCrossCuttingReview(single, ledger, hunk)).toBe(false)
  expect(needsCrossCuttingReview(single, ledger, `old mode 100644\nnew mode 100755\n${hunk}`)).toBe(
    true,
  )
  expect(needsCrossCuttingReview(single, ledger, hunk.replace("b/text", "b/elsewhere"))).toBe(true)
  const packet = taskScopePacket(
    { ...input, root: input.worktree, diff, evidence: "passed" },
    { id: CROSS_CUTTING_SCOPE_ID, crossCutting: true, description: "", material: "" },
  )
  expect(packet).toContain(changes)
  const [assignment] = packet.split("# Diff under review")
  expect(assignment).toContain("Judge every file change outside the line ranges")
  for (const kind of ["mode", "rename", "binary", "empty file"]) {
    expect(assignment).toContain(kind)
  }
})

test.each([
  ["a file whose mode changed", MODE_CHANGED],
  ["a binary file", `${BINARY}:1`],
  ["a renamed file, by its new name", `${MOVED_TO}:2`],
  ["a renamed file, by the name it was taken from", MOVED_FROM],
  ["an empty new file", EMPTY_NEW],
])(
  "a finding that names %s is at changed code, though the diff has no hunk for it",
  async (_case, file) => {
    const lines = changedLinesOf(await hunklessDiff())
    expect(atChangedCode(defect("named", file), lines)).toBe(true)
    const { kept, dropped } = settleLaterFindings([defect("named", file)], [], lines)
    expect(kept).toHaveLength(1)
    expect(dropped).toEqual([])
  },
)

test("a finding in a file the change left alone is still not at changed code", async () => {
  const lines = changedLinesOf(await hunklessDiff())
  expect(atChangedCode(defect("elsewhere", `${UNTOUCHED}:1`), lines)).toBe(false)
  expect([...lines.keys()]).not.toContain("")
})

test("a scope that holds lines of a file changed as a whole is judged again", async () => {
  const lines = changedLinesOf(await hunklessDiff())
  const scopes = [
    { id: "moved", ranges: [{ file: MOVED_TO, start: 1, end: SCOPE_END }] },
    { id: "untouched", ranges: [{ file: UNTOUCHED, start: 1, end: SCOPE_END }] },
  ]
  expect(touchedScopes(scopes, lines, []).map((scope) => scope.id)).toEqual(["moved"])
})

test("a renamed file that also changed lines counts whole at the name it was taken from", () => {
  const diff = [
    "diff --git a/src/old-name.ts b/src/new-name.ts",
    "similarity index 80%",
    "rename from src/old-name.ts",
    "rename to src/new-name.ts",
    "--- a/src/old-name.ts",
    "+++ b/src/new-name.ts",
    "@@ -5 +5 @@",
    "-before",
    "+after",
  ].join("\n")
  const lines = changedLinesOf(diff)
  expect(atChangedCode(defect("old", "src/old-name.ts:1"), lines)).toBe(true)
  expect(atChangedCode(defect("new, changed", "src/new-name.ts:5"), lines)).toBe(true)
  expect(atChangedCode(defect("new, untouched", "src/new-name.ts:1"), lines)).toBe(false)
})

test.each([
  [
    "a mode change",
    [String.raw`diff --git "a/src/\q.sh" "b/src/\q.sh"`, "old mode 100644", "new mode 100755"],
  ],
  [
    "a rename",
    [
      "diff --git a/src/a.ts b/src/b.ts",
      "similarity index 100%",
      "rename from src/a.ts",
      String.raw`rename to "src/\q.ts"`,
    ],
  ],
])(
  "%s whose file's name cannot be read keeps a finding in a file no named change matches",
  (_case, part) => {
    const lines = changedLinesOf(part.join("\n"))
    expect(atChangedCode(defect("anywhere", `${UNTOUCHED}:1`), lines)).toBe(true)
  },
)
