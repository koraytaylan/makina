import { expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  MAX_NAMED_PATHS,
  namedPaths,
  planRecordsRefusal,
  uncommittedPlanRecords,
} from "../src/baseCheckout.ts"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { PLAN_RECORDS_ROOT } from "../src/planPaths.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const directories = scratchDirectories("makina-base-checkout-")

/** The plan record every fixture commits. */
const RECORD = `${PLAN_RECORDS_ROOT}/0001-widget/PLAN.md`

/** The paths a test holds uncommitted, one more than a refusal names. */
const MANY = MAX_NAMED_PATHS + 2

/** Write `content` as `path` under `root`, making its directory. */
async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true })
  await writeFile(join(root, path), content)
}

/** A repository with a committed plan record and a committed file outside the plan records. */
async function repository(): Promise<string> {
  const root = await directories()
  await initTestRepository(root)
  await write(root, RECORD, "plan\n")
  await write(root, "src/code.ts", "code\n")
  await commitAll(root, "test: base")
  return root
}

test("a clean checkout and changes outside the plan records are not refused", async () => {
  const root = await repository()
  expect(await planRecordsRefusal(root)).toBeUndefined()
  await write(root, "src/code.ts", "edited\n")
  await write(root, "src/staged.ts", "staged\n")
  await gitOk(root, ["add", "src/staged.ts"])
  await write(root, "notes/untracked.md", "mine\n")
  expect(await planRecordsRefusal(root)).toBeUndefined()
  expect(await uncommittedPlanRecords(root)).toEqual([])
})

test("an unstaged change to a plan record is refused and named", async () => {
  const root = await repository()
  await write(root, RECORD, "edited\n")
  expect(await planRecordsRefusal(root)).toBe(
    `the plan records under ${PLAN_RECORDS_ROOT} have uncommitted changes in ${root} (${RECORD}); commit or discard them, then run the command again`,
  )
})

test("a staged change to a plan record is refused and named", async () => {
  const root = await repository()
  const added = `${PLAN_RECORDS_ROOT}/0002-gadget/PLAN.md`
  await write(root, added, "new\n")
  await gitOk(root, ["add", added])
  expect(await planRecordsRefusal(root)).toContain(`(${added})`)
})

test("an untracked plan record is refused and named, each file on its own", async () => {
  const root = await repository()
  const first = `${PLAN_RECORDS_ROOT}/0002-gadget/PLAN.md`
  const second = `${PLAN_RECORDS_ROOT}/0002-gadget/STATUS.md`
  await write(root, first, "new\n")
  await write(root, second, "new\n")
  expect(await uncommittedPlanRecords(root)).toEqual([first, second])
})

test("a deleted plan record is refused and named", async () => {
  const root = await repository()
  await rm(join(root, RECORD))
  expect(await planRecordsRefusal(root)).toContain(`(${RECORD})`)
})

test("a plan record renamed is listed as both of its files", async () => {
  const root = await repository()
  const renamed = `${PLAN_RECORDS_ROOT}/0001-widget/RENAMED.md`
  await gitOk(root, ["mv", RECORD, renamed])
  expect(await uncommittedPlanRecords(root)).toEqual([RECORD, renamed])
})

test("paths past the first five are counted, not named", async () => {
  const root = await repository()
  const paths = Array.from(
    { length: MANY },
    (_unused, index) => `${PLAN_RECORDS_ROOT}/0003-many/f${index}.md`,
  )
  await Promise.all(paths.map((path) => write(root, path, "new\n")))
  const refusal = await planRecordsRefusal(root)
  expect(refusal).toContain(`${paths.slice(0, MAX_NAMED_PATHS).join(", ")} and 2 more paths)`)
  expect(refusal).not.toContain(paths[MAX_NAMED_PATHS] ?? "")
})

test("a path the plan records name literally is judged literally, never as a pattern", async () => {
  const root = await repository()
  await write(root, `${PLAN_RECORDS_ROOT}/0004-star/[a]*.md`, "new\n")
  expect(await uncommittedPlanRecords(root)).toEqual([`${PLAN_RECORDS_ROOT}/0004-star/[a]*.md`])
})

test("namedPaths names up to five paths and counts the rest", () => {
  expect(namedPaths(["a", "b"])).toBe("a, b")
  expect(namedPaths(["a", "b", "c", "d", "e"])).toBe("a, b, c, d, e")
  expect(namedPaths(["a", "b", "c", "d", "e", "f"])).toBe("a, b, c, d, e and 1 more path")
  expect(namedPaths(["a", "b", "c", "d", "e", "f", "g"])).toBe("a, b, c, d, e and 2 more paths")
})
