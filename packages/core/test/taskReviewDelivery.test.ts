import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { withJournal } from "../src/journal.ts"
import { findingsBeyondSnapshot, unusableRound } from "../src/taskReviewDelivery.ts"
import type { TaskReviewRound } from "../src/taskReviewRound.ts"
import type { TaskDriveState } from "../src/taskRunState.ts"
import type { Finding } from "../src/types.ts"
import { findingLastLine } from "../src/verdict.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { journalOfType, testJournal } from "./journalFixture.ts"

const scratch = scratchDirectories("makina-review-delivery-")

/** The judged module's line count; its last line has no newline. */
const MODULE_LINES = 150
/** The judged notes' line count; each line has its newline. */
const NOTES_LINES = 2
const PAST_MODULE = MODULE_LINES + 1
const PAST_NOTES = NOTES_LINES + 1
const RANGE_START = MODULE_LINES - 10
const RANGE_END = MODULE_LINES + 10
const MISSING_LINE = 999
/** A range locator's end line, and the line a `line:column` locator names. */
const RANGE_END_LINE = 674
const COLUMN_LOCATOR_LINE = 12

const MODULE = Array.from(
  { length: MODULE_LINES },
  (_unused, index) => `export const v${index} = ${index}`,
).join("\n")
const NOTES = "first\nsecond\n"

/** A finding that names one file locator, its title being the locator itself. */
function finding(file: string): Finding {
  return { title: file, file }
}

/** A repository whose one commit holds the judged module and notes, and returns that commit. */
async function judgedCommit(): Promise<{ root: string; head: string }> {
  const root = await scratch()
  await initTestRepository(root)
  await writeFile(join(root, "mathmod.ts"), MODULE)
  await writeFile(join(root, "notes.md"), NOTES)
  await commitAll(root, "test: the judged snapshot")
  return { root, head: (await gitOk(root, ["rev-parse", "HEAD"])).trim() }
}

test("a finding's last line is its locator's line, range end or line of line:column", () => {
  const last = (file: string | undefined) => findingLastLine({ title: "issue", file })
  expect(last(`crates/a.rs:671-${RANGE_END_LINE}`)).toBe(RANGE_END_LINE)
  expect(last(`src/a.ts:${COLUMN_LOCATOR_LINE}:4`)).toBe(COLUMN_LOCATOR_LINE)
  expect(last(`src/a.ts:${COLUMN_LOCATOR_LINE}`)).toBe(COLUMN_LOCATOR_LINE)
  expect(last("src/a.ts")).toBeUndefined()
  expect(last(undefined)).toBeUndefined()
})

test("repeated citations read a snapshot path once and keep every misplaced finding in order", async () => {
  const { root, head } = await judgedCommit()
  const journal = await testJournal()
  const first = finding("notes.md:3")
  const last = finding(join(root, "notes.md:4"))
  const flagged = await withJournal(journal, () =>
    findingsBeyondSnapshot(root, head, [first, finding("./notes.md:1"), last]),
  )
  expect(flagged).toEqual([first, last])
  expect(await journalOfType(journal.directory, "git")).toHaveLength(2)
})

test("a finding past the end of its judged file is flagged, one within it is not", async () => {
  const { root, head } = await judgedCommit()
  const flagged = await findingsBeyondSnapshot(root, head, [
    finding(`mathmod.ts:${MODULE_LINES}`),
    finding(`mathmod.ts:${PAST_MODULE}`),
    finding(`mathmod.ts:${RANGE_START}-${RANGE_END}`),
    finding(`notes.md:${NOTES_LINES}`),
    finding(`notes.md:${PAST_NOTES}`),
  ])
  expect(flagged.map((candidate) => candidate.file)).toEqual([
    `mathmod.ts:${PAST_MODULE}`,
    `mathmod.ts:${RANGE_START}-${RANGE_END}`,
    `notes.md:${PAST_NOTES}`,
  ])
})

test("findings that name no line, no file or a file the commit lacks are not flagged", async () => {
  const { root, head } = await judgedCommit()
  const flagged = await findingsBeyondSnapshot(root, head, [
    finding("mathmod.ts"),
    finding(`missing.ts:${MISSING_LINE}`),
    finding("src/"),
    finding(""),
  ])
  expect(flagged).toEqual([])
})

test("the judged commit decides, not a working tree edited after it", async () => {
  const { root, head } = await judgedCommit()
  await writeFile(join(root, "mathmod.ts"), `${MODULE}\nexport const extra = 1\n`)
  const flagged = await findingsBeyondSnapshot(root, head, [finding(`mathmod.ts:${PAST_MODULE}`)])
  expect(flagged.map((candidate) => candidate.file)).toEqual([`mathmod.ts:${PAST_MODULE}`])
})

test("a file cited by its absolute path in the checkout is judged as that file, and a path outside it is not judged", async () => {
  const { root, head } = await judgedCommit()
  const absolute = join(root, "mathmod.ts")
  const flagged = await findingsBeyondSnapshot(root, head, [
    finding(`${absolute}:${MODULE_LINES}`),
    finding(`${absolute}:${PAST_MODULE}`),
    finding(`${join(root, "..", "elsewhere.ts")}:${PAST_MODULE}`),
    finding(`../elsewhere.ts:${PAST_MODULE}`),
  ])
  expect(flagged.map((candidate) => candidate.file)).toEqual([`${absolute}:${PAST_MODULE}`])
})

test("unusableRound drops only the scope verdicts citing lines past EOF and preserves unaffected scopes", async () => {
  const { root, head } = await judgedCommit()
  await mkdir(join(root, ".makina", "factory", "0001-p"), { recursive: true })
  const badFinding = finding(`mathmod.ts:${PAST_MODULE}`)
  const goodFinding = finding(`mathmod.ts:${MODULE_LINES}`)
  const roundRecord = {
    key: "k1",
    verdicts: {
      "scope-ok": { verdict: "REJECT" as const, findings: [goodFinding], resolved: [] },
      "scope-bad": { verdict: "REJECT" as const, findings: [badFinding], resolved: [] },
    },
  }
  const tstate = {
    reviewAttempt: 1,
    reviewAttempts: 1,
    reviewRound: roundRecord,
  }
  const checkpoint = {
    slug: "0001-p",
    planDir: "docs/plans/0001-p",
    baseBranch: "main",
    base: head,
    planBranch: "plan/0001-p",
    integrationWorktree: root,
    startedAt: 0,
    updatedAt: 0,
    phase: "running",
    tasks: { t1: tstate },
  } as unknown as Checkpoint
  const state = {
    stage: "review",
    evidence: "",
    context: {
      deps: { root, log: () => undefined } as unknown as FactoryDeps,
      checkpoint,
      worktree: root,
      task: { id: "t1" },
      tstate,
    },
  } as unknown as TaskDriveState
  const round: TaskReviewRound = {
    rejected: ["scope-ok", "scope-bad"],
    uncovered: [],
    findings: [goodFinding, badFinding],
    resolved: [],
  }
  const progress = await unusableRound(state, round, head, [])
  expect(progress?.done).toBe(false)
  expect(tstate.reviewRound.verdicts as Record<string, unknown>).toEqual({
    "scope-ok": { verdict: "REJECT", findings: [goodFinding], resolved: [] },
  })
})

test("unusableRound drops only the misplaced scope even when merged round findings are rebuilt objects", async () => {
  const { root, head } = await judgedCommit()
  await mkdir(join(root, ".makina", "factory", "0001-p"), { recursive: true })
  const scopeFinding = finding(`mathmod.ts:${PAST_MODULE}`)
  const goodFinding = finding(`mathmod.ts:${MODULE_LINES}`)
  const roundRecord = {
    key: "k1",
    verdicts: {
      "scope-ok": { verdict: "REJECT" as const, findings: [goodFinding], resolved: [] },
      "scope-bad": { verdict: "REJECT" as const, findings: [scopeFinding], resolved: [] },
    },
  }
  const tstate = { reviewAttempt: 1, reviewAttempts: 1, reviewRound: roundRecord }
  const checkpoint = { slug: "0001-p", tasks: { t1: tstate } } as unknown as Checkpoint
  const state = {
    stage: "review",
    evidence: "",
    context: {
      deps: { root, log: () => undefined } as unknown as FactoryDeps,
      checkpoint,
      worktree: root,
      task: { id: "t1" },
      tstate,
    },
  } as unknown as TaskDriveState
  const round: TaskReviewRound = {
    rejected: ["scope-ok", "scope-bad"],
    uncovered: [],
    findings: [{ title: "merged", file: `mathmod.ts:${PAST_MODULE}` }],
    resolved: [],
  }
  const progress = await unusableRound(state, round, head, [])
  expect(progress?.done).toBe(false)
  expect(tstate.reviewRound.verdicts as Record<string, unknown>).toEqual({
    "scope-ok": { verdict: "REJECT", findings: [goodFinding], resolved: [] },
  })
})
