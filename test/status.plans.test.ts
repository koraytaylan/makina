import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { readPlanStatusMarker, recordPlanRun, writeStatusMarker } from "../src/status.ts"
import { assessPlanCompletion, planStatusError } from "../src/statusDependencies.ts"
import { ROLLUP_COMPLETE, recordRollupRow } from "../src/statusRollup.ts"
import { scratchDirectories } from "./execution.ts"
import { board, publishPlan } from "./statusHarness.ts"

const scratch = scratchDirectories("makina-status-test-")

test("reads the plan's own STATUS.md marker from frontmatter and from a bullet", async () => {
  const root = await scratch()
  const dir = join(root, "docs", "plans", "0001-a")
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "STATUS.md"), "---\nstatus: completed\n---\n# Plan 0001\n")
  expect(await readPlanStatusMarker(dir)).toBe("completed")
  // Authoring synonyms in a dependency's frontmatter release dependents as completed.
  await writeFile(join(dir, "STATUS.md"), "---\nstatus: Done\n---\n# Plan 0001\n")
  expect(await readPlanStatusMarker(dir)).toBe("completed")
  await writeFile(join(dir, "STATUS.md"), "---\nstatus: complete\n---\n# Plan 0001\n")
  expect(await readPlanStatusMarker(dir)).toBe("completed")
  await writeFile(join(dir, "STATUS.md"), "# Plan 0001\n- **Status:** In progress.\n")
  expect(await readPlanStatusMarker(dir)).toBe("in_progress")
  // Trailing whitespace is trimmed before the period, and case folds in normalization.
  await writeFile(join(dir, "STATUS.md"), "# Plan 0001\r\n- **Status:** COMPLETED. \r\n")
  expect(await readPlanStatusMarker(dir)).toBe("completed")
  // An empty frontmatter block is still a block, so the legacy bullet is not consulted.
  await writeFile(join(dir, "STATUS.md"), "---\n---\n- **Status:** Completed.\n")
  expect(await readPlanStatusMarker(dir)).toBeUndefined()
})

test("writeStatusMarker fills an empty frontmatter block instead of stacking another", async () => {
  const root = await scratch()
  const path = join(root, "task.md")
  await writeFile(path, "---\n---\nbody\n---\nmore\n")
  await writeStatusMarker(path, "done")
  expect(await readFile(path, "utf8")).toBe("---\nstatus: done\n---\nbody\n---\nmore\n")
  await writeStatusMarker(path, "failed")
  expect(await readFile(path, "utf8")).toBe("---\nstatus: failed\n---\nbody\n---\nmore\n")
  await writeStatusMarker(join(root, "missing.md"), "done")
})

test("record writers treat ENOTDIR as absent but rethrow any other read failure", async () => {
  const root = await scratch()
  const file = join(root, "file.md")
  await writeFile(file, "x\n")
  // A path below a regular file is provably absent, exactly as the record readers classify it.
  await writeStatusMarker(join(file, "child.md"), "done")
  await mkdir(join(root, "dir.md"))
  await expect(writeStatusMarker(join(root, "dir.md"), "done")).rejects.toThrow("EISDIR")
  const planDir = join(root, "plan")
  await mkdir(join(planDir, "STATUS.md"), { recursive: true })
  await expect(recordPlanRun(planDir, "run")).rejects.toThrow("EISDIR")
  await mkdir(join(root, "docs", "plans", "STATUS.md"), { recursive: true })
  await expect(recordRollupRow(root, "0001-a", ROLLUP_COMPLETE, "1/1")).rejects.toThrow("EISDIR")
})

test("an unaligned refusal quotes an unrecognized roll-up cell as written", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-a", "---\nstatus: completed\n---\n")
  await board(root, "| 0001 | A | Completed ✅ | 1/1 | ok | [status](0001-a/STATUS.md) |")
  const unrecognized = await assessPlanCompletion(root, "0001-a")
  expect(unrecognized).toMatchObject({ completed: false, rollup: "todo" })
  expect(unrecognized.detail).toBe(
    "0001-a is unaligned: STATUS.md says 'completed' but the roll-up row status 'Completed ✅' reads as 'todo'",
  )
  // A cell that already names its status needs no separate reading.
  await board(root, "| 0001 | A | In progress | 0/1 | pending | [status](0001-a/STATUS.md) |")
  expect((await assessPlanCompletion(root, "0001-a")).detail).toBe(
    "0001-a is unaligned: STATUS.md says 'completed' but the roll-up row status 'In progress'",
  )
})

test("a plan is complete only when STATUS.md and the roll-up row agree", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-a", "---\nstatus: completed\n---\n")
  await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
  const aligned = await assessPlanCompletion(root, "0001-a")
  expect(aligned.completed).toBe(true)
  expect(aligned.rollup).toBe("completed")

  // Unaligned: STATUS.md complete, board still planned.
  await board(root, "| 0001 | A | 📋 Planned | 0/1 | pending | [status](0001-a/STATUS.md) |")
  const unaligned = await assessPlanCompletion(root, "0001-a")
  expect(unaligned.completed).toBe(false)
  expect(unaligned.detail).toContain("unaligned")
})

test("an in-progress roll-up row reads as in progress but never as completed", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-a", "---\nstatus: in_progress\n---\n")
  await board(root, "| 0001 | A | In progress | 0/1 | pending | status |")
  expect((await assessPlanCompletion(root, "0001-a")).rollup).toBe("in_progress")
  const assessment = await assessPlanCompletion(root, "0001-a")
  expect(assessment).toMatchObject({ completed: false, detail: "0001-a is 'in_progress'" })
  const unknown = await Promise.all(
    ["🚧 Building", "complete-ish", "Done soon"].map(async (cell) => {
      const other = await scratch()
      await board(other, `| 0001 | A | ${cell} | 0/1 | pending | status |`)
      return (await assessPlanCompletion(other, "0001-a")).rollup
    }),
  )
  expect(unknown).toEqual(["todo", "todo", "todo"])
})

test("planStatusError refuses on a missing dependency and on an incomplete one", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-a", "---\nstatus: completed\n---\n")
  await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")

  const missing = await planStatusError(root, "0002-b", ["nope"])
  expect(missing).toContain("depends on nope")
  expect(missing).toContain("no plan directory at docs/plans/nope")

  await publishPlan(root, "0003-c", "---\nstatus: in_progress\n---\n")
  const incomplete = await planStatusError(root, "0002-b", ["0003-c"])
  expect(incomplete).toContain("cannot start yet")

  // Positive control: every dependency completed in both records.
  expect(await planStatusError(root, "0002-b", ["0001-a"])).toBeUndefined()
})
