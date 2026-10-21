import { afterEach, describe, expect, test } from "bun:test"
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { ensureGitignore } from "../src/checkpoint.ts"
import { gitOk, statusClean } from "../src/git.ts"
import { PLAN_ROLLUP_RECORD } from "../src/planPaths.ts"
import {
  assessPlanCompletion,
  factoryRunsSections,
  planStatusError,
  ROLLUP_COMPLETE,
  readPlanStatusMarker,
  readPlanStatusRecord,
  recordPlanRun,
  recordRollupRow,
  writeStatusMarker,
} from "../src/status.ts"
import { initTestRepository } from "./execution.ts"

/** The runs section after a second entry joins the approved first one. */
const RUNS_AFTER_SECOND = /^\n\n- 2026-01-01 00:00:00Z — first\n- \S+ \S+ — second\n\n$/u
/** A runs section created at the end of a document with one stamped entry. */
const NEW_RUNS_SECTION = /^\n## Factory runs\n\n- \S+ \S+ — completed\n$/u
/** A CRLF runs section with a stamped entry appended before the following section. */
const CRLF_RUN_BEFORE_SECTION =
  /^# Status\r\n\r\n## Factory runs\r\n\r\n- old\r\n- \S+ \S+ — new\r\n\r\n## Notes\r\n$/u
/** A stamped CRLF entry filling a runs section that was empty before the following section. */
const CRLF_RUN_INTO_EMPTY_SECTION =
  /^# S\r\n\r\n## Factory runs\r\n- \S+ \S+ — run\r\n\r\n## Notes\r\nx\r\n$/u
/** A carriage return or line feed outside a complete CRLF pair. */
const LONE_LINE_BREAK_CHARACTER = /[\r\n]/u
/** A CRLF runs section created at the end of a document ending in a blank line. */
const CRLF_NEW_RUNS_SECTION = /^# Status\r\n\r\n## Factory runs\r\n\r\n- \S+ \S+ — first\r\n$/u

let bases: string[] = []

afterEach(async () => {
  await Promise.all(bases.map((base) => rm(base, { recursive: true, force: true })))
  bases = []
})

async function scratch(): Promise<string> {
  const base = join(tmpdir(), `makina-status-test-${crypto.randomUUID()}`)
  bases.push(base)
  await mkdir(base, { recursive: true })
  return base
}

describe("plan STATUS.md run records", () => {
  test("abbreviates home paths without changing sibling or unrelated paths", async () => {
    const planDir = await scratch()
    const home = homedir()
    const line = `checkout ${home}/repo; log ${home}/.cache/run.log; sibling ${home}-other/repo; relative docs/plans; external /opt/repo; existing ~/repo`
    await recordPlanRun(planDir, line)
    const text = await readFile(join(planDir, "STATUS.md"), "utf8")
    expect(text).toContain(
      `checkout ~/repo; log ~/.cache/run.log; sibling ${home}-other/repo; relative docs/plans; external /opt/repo; existing ~/repo`,
    )
    expect(text).not.toContain(`${home}/`)
  })

  test("appends a Factory runs section", async () => {
    const planDir = await scratch()
    await writeFile(join(planDir, "STATUS.md"), "# Plan 0001 — status\n")
    await recordPlanRun(planDir, "completed 2/2")
    const text = await readFile(join(planDir, "STATUS.md"), "utf8")
    expect(text).toContain("## Factory runs")
    expect(text).toContain("- ")
    expect(text).toContain("completed 2/2")
    await recordPlanRun(planDir, "rerun completed")
    const text2 = await readFile(join(planDir, "STATUS.md"), "utf8")
    expect(text2).toContain("rerun completed")
    expect(text2.match(/## Factory runs/gu)).toHaveLength(1)
  })
})

describe("Factory runs section placement", () => {
  test("appends each entry to the end of the runs section, before later sections", async () => {
    const planDir = await scratch()
    const original =
      "# Status\n\n## Factory runs\n\n- 2026-01-01 00:00:00Z — first\n\n## Notes\n\nApproved prose.\n"
    await writeFile(join(planDir, "STATUS.md"), original)
    await recordPlanRun(planDir, "second")
    const text = await readFile(join(planDir, "STATUS.md"), "utf8")
    const sections = factoryRunsSections(text)
    expect(sections.runs).toMatch(RUNS_AFTER_SECOND)
    expect(sections.after).toBe("## Notes\n\nApproved prose.\n")
    expect(`${sections.before}${sections.heading}${sections.runs}${sections.after}`).toBe(text)
  })

  test("only a whole-line level-two heading opens the section", async () => {
    const planDir = await scratch()
    const original =
      "# Status\n\nThe factory writes a ## Factory runs log.\n\n### Factory runs\n\nAuthor note.\n"
    await writeFile(join(planDir, "STATUS.md"), original)
    await recordPlanRun(planDir, "completed")
    const text = await readFile(join(planDir, "STATUS.md"), "utf8")
    expect(text.startsWith(original)).toBe(true)
    expect(text.slice(original.length)).toMatch(NEW_RUNS_SECTION)
    expect(factoryRunsSections(original)).toEqual({ before: original, runs: "", after: "" })
  })
})

describe("roll-up board row update", () => {
  test("updates the matching plan row", async () => {
    const root = await scratch()
    const plansDir = join(root, "docs", "plans")
    await mkdir(plansDir, { recursive: true })
    await writeFile(
      join(plansDir, "STATUS.md"),
      "# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math/STATUS.md) |\n",
    )
    await recordRollupRow(root, "0001-add-math", "✅ Complete", "2/2")
    const text = await readFile(join(plansDir, "STATUS.md"), "utf8")
    expect(text).toContain("✅ Complete")
    expect(text).toContain("| 2/2 |")
    expect(text).not.toContain("📋 Planned")
  })

  test("creates a missing board and appends a missing row", async () => {
    const root = await scratch()
    await recordRollupRow(root, "0001-add-math", "✅ Complete", "2/2")
    expect(await readFile(join(root, "docs/plans/STATUS.md"), "utf8")).toContain("| 0001 |")
    const plansDir = join(root, "docs", "plans")
    await mkdir(plansDir, { recursive: true })
    await writeFile(
      join(plansDir, "STATUS.md"),
      "# board\n\n| 0002 | other | 📋 Planned | 0/1 | x | y |\n",
    )
    // A board without a row for this plan gains one, so the two records align.
    await recordRollupRow(root, "0001-add-math", "✅ Complete", "2/2")
    const text = await readFile(join(plansDir, "STATUS.md"), "utf8")
    expect(text).toContain("| 0001 | 0001-add-math | ✅ Complete | 2/2 |")
  })
})

describe("roll-up board row formatting", () => {
  test("rewrites the row exactly, with no trailing space and its CRLF ending kept", async () => {
    const root = await scratch()
    const plansDir = join(root, "docs", "plans")
    await mkdir(plansDir, { recursive: true })
    const header =
      "| Plan | Title | Status | Tasks | Outcome | Status doc |\r\n|---|---|---|---|---|---|\r\n"
    await writeFile(
      join(plansDir, "STATUS.md"),
      `# board\r\n\r\n${header}| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math/STATUS.md) |\r\n`,
    )
    await recordRollupRow(root, "0001-add-math", "✅ Complete", "2/2")
    expect(await readFile(join(plansDir, "STATUS.md"), "utf8")).toBe(
      `# board\r\n\r\n${header}| 0001 | Add math | ✅ Complete | 2/2 | outcome | [status](0001-add-math/STATUS.md) |\r\n`,
    )
  })

  test("a row without a closing pipe keeps every cell and gains one", async () => {
    const root = await scratch()
    const plansDir = join(root, "docs", "plans")
    await mkdir(plansDir, { recursive: true })
    await writeFile(
      join(plansDir, "STATUS.md"),
      "# board\n\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math/STATUS.md)\n",
    )
    await recordRollupRow(root, "0001-add-math", "✅ Complete", "2/2")
    expect(await readFile(join(plansDir, "STATUS.md"), "utf8")).toBe(
      "# board\n\n| 0001 | Add math | ✅ Complete | 2/2 | outcome | [status](0001-add-math/STATUS.md) |\n",
    )
  })
})

async function publishPlan(root: string, slug: string, statusText: string): Promise<void> {
  const dir = join(root, "docs", "plans", slug)
  await mkdir(join(dir, "tasks"), { recursive: true })
  await writeFile(join(dir, "STATUS.md"), statusText)
}

/** The roll-up board's table header and separator lines. */
const BOARD_HEADER =
  "| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n"

async function board(root: string, row: string): Promise<void> {
  const plansDir = join(root, "docs", "plans")
  await mkdir(plansDir, { recursive: true })
  await writeFile(join(plansDir, "STATUS.md"), `# Plans — roll-up board\n\n${BOARD_HEADER}${row}\n`)
}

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

/** Directory mode that grants nobody any access, making a directory unreadable. */
const NO_ACCESS_MODE = 0o000
/** Directory mode restored before cleanup so the scratch tree can be removed. */
const OWNER_ACCESS_MODE = 0o700

test("planStatusError counts a non-directory at the plan path as missing", async () => {
  const root = await scratch()
  await mkdir(join(root, "docs/plans"), { recursive: true })
  await writeFile(join(root, "docs/plans/nope"), "not a plan directory\n")
  expect(await planStatusError(root, "0002-b", ["nope"])).toContain(
    "no plan directory at docs/plans/nope",
  )
})

test("planStatusError reports an unreadable dependency directory by its error, not as absent", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-a", "---\nstatus: completed\n---\n")
  await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
  const plans = join(root, "docs/plans")
  await chmod(plans, NO_ACCESS_MODE)
  try {
    // Root bypasses permission bits, so the unreadable case is only observable for other users.
    if (process.getuid?.() !== 0) {
      const refusal = await planStatusError(root, "0002-b", ["0001-a"])
      expect(refusal).toContain(
        "- 0001-a: plan directory at docs/plans/0001-a is unreadable (EACCES)",
      )
      expect(refusal).not.toContain("no plan directory")
    }
  } finally {
    await chmod(plans, OWNER_ACCESS_MODE)
  }
  // Positive control: the same dependency releases once it is readable again.
  expect(await planStatusError(root, "0002-b", ["0001-a"])).toBeUndefined()
})

test("neither a single completed record nor an 'incomplete' row releases a dependency", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-a", "---\nstatus: completed\n---\n")
  expect((await assessPlanCompletion(root, "0001-a")).completed).toBe(false)
  await board(root, "| 0001 | A | incomplete | 0/1 | pending | status |")
  expect((await assessPlanCompletion(root, "0001-a")).completed).toBe(false)
  await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | status |")
  await rm(join(root, "docs/plans/0001-a/STATUS.md"))
  expect((await assessPlanCompletion(root, "0001-a")).completed).toBe(false)
})

test("a refusal names every missing completion record at once", async () => {
  const root = await scratch()
  await mkdir(join(root, "docs/plans/0001-a"), { recursive: true })
  expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
    completed: false,
    detail: `missing completion record in 0001-a/STATUS.md and ${PLAN_ROLLUP_RECORD}`,
  })
  await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | status |")
  expect((await assessPlanCompletion(root, "0001-a")).detail).toBe(
    "missing completion record in 0001-a/STATUS.md",
  )
  // An existing record without a status is not reported as missing.
  await publishPlan(root, "0001-a", "# Status\n")
  expect((await assessPlanCompletion(root, "0001-a")).detail).toBe("0001-a/STATUS.md has no status")
  await publishPlan(root, "0002-b", "---\nstatus: completed\n---\n")
  expect((await assessPlanCompletion(root, "0002-b")).detail).toBe(
    `missing completion record in ${PLAN_ROLLUP_RECORD}`,
  )
})

test("invalid status frontmatter cannot fall back to a completed bullet", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-a", "---\nstatus: nonsense\n---\n- **Status:** Complete.\n")
  expect(await readPlanStatusMarker(join(root, "docs/plans/0001-a"))).toBeUndefined()
})

describe("gitignore coverage", () => {
  test("appends both state and local-settings rules only when not covered", async () => {
    const root = await scratch()
    await writeFile(join(root, ".gitignore"), "target/\n")
    expect(await ensureGitignore(root)).toBe(true)
    const text = await readFile(join(root, ".gitignore"), "utf8")
    expect(text).toContain("/.makina/factory/")
    expect(text).toContain("/.makina/factory.toml")
    expect(await ensureGitignore(root)).toBe(false)
  })

  test("respects existing coverage in several spellings", async () => {
    await Promise.all(
      ["/.makina", ".makina", "/.makina/factory/", ".makina/factory"].map(async (rule) => {
        const root = await scratch()
        await writeFile(join(root, ".gitignore"), `${rule}\n/.makina/factory.toml\n`)
        expect(await ensureGitignore(root)).toBe(false)
      }),
    )
  })

  test("drops the legacy settings exception from a nested scaffold", async () => {
    const root = await scratch()
    await mkdir(join(root, ".makina"), { recursive: true })
    await writeFile(join(root, ".makina", ".gitignore"), "/*\n!/.gitignore\n!/factory.toml\n")
    expect(await ensureGitignore(root)).toBe(true)
    expect(await readFile(join(root, ".makina", ".gitignore"), "utf8")).toBe("/*\n!/.gitignore\n")
  })

  test("local factory settings never mark a checkout dirty", async () => {
    const root = await scratch()
    await initTestRepository(root)
    await ensureGitignore(root)
    await gitOk(root, ["add", ".gitignore"])
    await gitOk(root, ["commit", "-qm", "chore: ignore factory settings"])
    await mkdir(join(root, ".makina"), { recursive: true })
    await writeFile(join(root, ".makina", "factory.toml"), 'base_branch = "main"\n')
    expect(await statusClean(root)).toBe(true)
    await writeFile(join(root, "README.md"), "real change\n")
    expect(await statusClean(root)).toBe(false)
  })
})

test("each plan reads, writes and releases on its own row, never its sibling's", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-a", "---\nstatus: completed\n---\n")
  await publishPlan(root, "0001-b", "---\nstatus: in_progress\n---\n")
  await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
  // 0001-b has no row of its own: it must not inherit 0001-a's completion.
  expect((await assessPlanCompletion(root, "0001-b")).rollup).toBeUndefined()
  expect((await assessPlanCompletion(root, "0001-b")).completed).toBe(false)
  expect(await planStatusError(root, "0002-c", ["0001-b"])).toContain("cannot start yet")

  // Recording 0001-b appends its own row and leaves 0001-a's untouched.
  await recordRollupRow(root, "0001-b", "In progress", "0/1")
  const text = await readFile(join(root, "docs/plans/STATUS.md"), "utf8")
  expect(text).toContain("| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
  expect(text).toContain("| 0001 | 0001-b | In progress | 0/1 | — | [status](0001-b/STATUS.md) |")
  expect((await assessPlanCompletion(root, "0001-a")).rollup).toBe("completed")
  expect((await assessPlanCompletion(root, "0001-b")).rollup).toBe("in_progress")
  expect(await planStatusError(root, "0002-c", ["0001-a"])).toBeUndefined()

  // Updating 0001-b's row changes only that row.
  await recordRollupRow(root, "0001-b", ROLLUP_COMPLETE, "1/1")
  const updated = await readFile(join(root, "docs/plans/STATUS.md"), "utf8")
  expect(updated).toContain("| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
  expect(updated).toContain(
    "| 0001 | 0001-b | ✅ Complete | 1/1 | — | [status](0001-b/STATUS.md) |",
  )
})

test("a Title cell naming the plan directory identifies the row without a link", async () => {
  const root = await scratch()
  await board(root, "| 0001 | 0001-a | ✅ Complete | 1/1 | ok | status |")
  expect((await assessPlanCompletion(root, "0001-a")).rollup).toBe("completed")
  expect((await assessPlanCompletion(root, "0001-b")).rollup).toBeUndefined()
})

test("a sole unnamed row with the number is used, a shared number fails closed", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-b", "---\nstatus: completed\n---\n")
  await board(root, "| 0001 | Legacy | ✅ Complete | 1/1 | ok | status |")
  expect((await assessPlanCompletion(root, "0001-b")).rollup).toBe("completed")

  await board(
    root,
    "| 0001 | Legacy | ✅ Complete | 1/1 | ok | status |\n| 0001 | A | 📋 Planned | 0/1 | x | [status](0001-a/STATUS.md) |",
  )
  expect((await assessPlanCompletion(root, "0001-b")).rollup).toBeUndefined()
  const assessment = await assessPlanCompletion(root, "0001-b")
  expect(assessment.completed).toBe(false)
  expect(assessment.rollup).toBeUndefined()
  expect(assessment.detail).toContain("ambiguous")
  const before = await readFile(join(root, "docs/plans/STATUS.md"), "utf8")
  await expect(recordRollupRow(root, "0001-b", ROLLUP_COMPLETE, "1/1")).rejects.toThrow("2 rows")
  expect(await readFile(join(root, "docs/plans/STATUS.md"), "utf8")).toBe(before)
  // The named sibling still resolves to its own row.
  expect((await assessPlanCompletion(root, "0001-a")).rollup).toBe("todo")
})

test("two rows naming the same plan are refused for reading and writing", async () => {
  const root = await scratch()
  await publishPlan(root, "0001-a", "---\nstatus: completed\n---\n")
  const rows = `${BOARD_HEADER}| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |\n| 0001 | A again | 📋 Planned | 0/1 | x | [status](./0001-a/STATUS.md) |\n`
  await mkdir(join(root, "docs/plans"), { recursive: true })
  await writeFile(join(root, "docs/plans/STATUS.md"), `# Plans\n\n${rows}`)
  expect((await assessPlanCompletion(root, "0001-a")).rollup).toBeUndefined()
  expect((await assessPlanCompletion(root, "0001-a")).completed).toBe(false)
  await expect(recordRollupRow(root, "0001-a", ROLLUP_COMPLETE, "1/1")).rejects.toThrow("refused")
})

describe("unreadable plan status is named, never reported missing", () => {
  test("an unrecognized frontmatter status names the value and fails closed", async () => {
    const root = await scratch()
    await publishPlan(root, "0001-a", "---\nstatus: finished\n---\n")
    await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
    expect(await readPlanStatusRecord(join(root, "docs/plans/0001-a"))).toEqual({
      kind: "unrecognized",
      raw: "finished",
    })
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      completed: false,
      detail: "0001-a/STATUS.md status 'finished' is not a recognized plan status",
    })
    await rm(join(root, "docs/plans/STATUS.md"))
    expect((await assessPlanCompletion(root, "0001-a")).detail).toBe(
      `missing completion record in ${PLAN_ROLLUP_RECORD}; 0001-a/STATUS.md status 'finished' is not a recognized plan status`,
    )
  })

  test("a legacy '✅ Complete' bullet reads as completed, like the roll-up cell", async () => {
    const root = await scratch()
    await publishPlan(root, "0001-a", "# Plan 0001\n- **Status:** ✅ Complete.\n")
    await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
    expect(await readPlanStatusMarker(join(root, "docs/plans/0001-a"))).toBe("completed")
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      own: "completed",
      rollup: "completed",
      completed: true,
    })
  })

  test("an absent STATUS.md is the only record reported missing", async () => {
    const root = await scratch()
    await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
    expect(await readPlanStatusRecord(join(root, "docs/plans/0001-a"))).toEqual({ kind: "absent" })
    expect((await assessPlanCompletion(root, "0001-a")).detail).toBe(
      "missing completion record in 0001-a/STATUS.md",
    )
  })
})

/** A board whose table is followed by a legend section. */
const LEGEND = "\n## Legend\n\nNotes here.\n"
const NEW_ROW = "| 0001 | 0001-a | ✅ Complete | 1/1 | — | [status](0001-a/STATUS.md) |"
const OTHER_ROW = "| 0002 | B | 📋 Planned | 0/1 | x | [status](0002-b/STATUS.md) |"

/** Write the roll-up board text exactly, then add the 0001-a row and return the result. */
async function boardAfterAppend(text: string): Promise<string> {
  const root = await scratch()
  const path = join(root, "docs", "plans", "STATUS.md")
  await mkdir(join(root, "docs", "plans"), { recursive: true })
  await writeFile(path, text)
  await recordRollupRow(root, "0001-a", "✅ Complete", "1/1")
  return readFile(path, "utf8")
}

describe("a missing roll-up row is added inside the table", () => {
  test("an empty table followed by a section gains the row under its delimiter", async () => {
    expect(await boardAfterAppend(`# Plans\n\n${BOARD_HEADER}${LEGEND}`)).toBe(
      `# Plans\n\n${BOARD_HEADER}${NEW_ROW}\n${LEGEND}`,
    )
  })

  test("a table with rows gains the row after its last row, the section unchanged", async () => {
    expect(await boardAfterAppend(`# Plans\n\n${BOARD_HEADER}${OTHER_ROW}\n${LEGEND}`)).toBe(
      `# Plans\n\n${BOARD_HEADER}${OTHER_ROW}\n${NEW_ROW}\n${LEGEND}`,
    )
  })

  test("a table ending the file without a line break is terminated before the row", async () => {
    expect(await boardAfterAppend(`# Plans\n\n${BOARD_HEADER}${OTHER_ROW}`)).toBe(
      `# Plans\n\n${BOARD_HEADER}${OTHER_ROW}\n${NEW_ROW}\n`,
    )
  })
})

/** Convert LF text to CRLF. */
const crlf = (text: string) => text.replaceAll("\n", "\r\n")

describe("status writers keep a CRLF record's line endings", () => {
  test("a row added to a CRLF board, including one ending in a blank line, is CRLF", async () => {
    const tableBoard = `# Plans\n\n${BOARD_HEADER}${OTHER_ROW}\n`
    expect(await boardAfterAppend(crlf(`${tableBoard}\n`))).toBe(
      crlf(`${tableBoard}${NEW_ROW}\n\n`),
    )
    expect(await boardAfterAppend(crlf(`${tableBoard}${LEGEND}`))).toBe(
      crlf(`${tableBoard}${NEW_ROW}\n${LEGEND}`),
    )
    // Without a table header the row starts a new CRLF table after a blank line.
    expect(await boardAfterAppend(crlf(`# board\n\n${OTHER_ROW}\n\n`))).toBe(
      crlf(`# board\n\n${OTHER_ROW}\n\n${BOARD_HEADER}${NEW_ROW}\n`),
    )
  })

  test("recordPlanRun appends a CRLF entry before a following section", async () => {
    const planDir = await scratch()
    const path = join(planDir, "STATUS.md")
    await writeFile(path, crlf("# Status\n\n## Factory runs\n\n- old\n\n## Notes\n"))
    await recordPlanRun(planDir, "new")
    const text = await readFile(path, "utf8")
    expect(text.replaceAll("\r\n", "")).not.toContain("\n")
    expect(text).toMatch(CRLF_RUN_BEFORE_SECTION)
    await writeFile(path, crlf("# Status\n\n"))
    await recordPlanRun(planDir, "first")
    expect(await readFile(path, "utf8")).toMatch(CRLF_NEW_RUNS_SECTION)
  })

  test("recordPlanRun fills an empty CRLF runs section without doubling its carriage return", async () => {
    const planDir = await scratch()
    const path = join(planDir, "STATUS.md")
    await writeFile(path, "# S\r\n\r\n## Factory runs\r\n## Notes\r\nx\r\n")
    await recordPlanRun(planDir, "run")
    const text = await readFile(path, "utf8")
    expect(text).not.toContain("\r\r\n")
    expect(text.replaceAll("\r\n", "")).not.toMatch(LONE_LINE_BREAK_CHARACTER)
    expect(text).toMatch(CRLF_RUN_INTO_EMPTY_SECTION)
  })

  test("writeStatusMarker adds a CRLF header to a CRLF document", async () => {
    const root = await scratch()
    const path = join(root, "task.md")
    await writeFile(path, "# Task\r\nbody\r\n")
    await writeStatusMarker(path, "done")
    expect(await readFile(path, "utf8")).toBe("---\r\nstatus: done\r\n---\r\n# Task\r\nbody\r\n")
  })
})

describe("a roll-up row written without a leading pipe", () => {
  const PIPELESS_ROW = "0001 | Add | 📋 Planned | 0/2 | out | [status](0001-add/STATUS.md)"

  test("is located, rewritten with its plan number and Outcome kept, and read by its Status cell", async () => {
    const root = await scratch()
    await publishPlan(root, "0001-add", "---\nstatus: completed\n---\n")
    await board(root, PIPELESS_ROW)
    expect(await assessPlanCompletion(root, "0001-add")).toMatchObject({
      own: "completed",
      rollup: "todo",
      completed: false,
    })
    await recordRollupRow(root, "0001-add", ROLLUP_COMPLETE, "2/2")
    expect(await readFile(join(root, "docs/plans/STATUS.md"), "utf8")).toBe(
      `# Plans — roll-up board\n\n${BOARD_HEADER}| 0001 | Add | ✅ Complete | 2/2 | out | [status](0001-add/STATUS.md) |\n`,
    )
    expect(await assessPlanCompletion(root, "0001-add")).toMatchObject({
      rollup: "completed",
      completed: true,
    })
  })
})

describe("an unreadable or malformed completion record is named as such", () => {
  test("a STATUS.md that is a directory is unreadable, not missing", async () => {
    const root = await scratch()
    await mkdir(join(root, "docs/plans/0001-a/STATUS.md"), { recursive: true })
    await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
    expect(await readPlanStatusRecord(join(root, "docs/plans/0001-a"))).toEqual({
      kind: "unreadable",
      code: "EISDIR",
    })
    expect(await readPlanStatusMarker(join(root, "docs/plans/0001-a"))).toBeUndefined()
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      completed: false,
      detail: "0001-a/STATUS.md is unreadable (EISDIR)",
    })
  })

  test("a roll-up board that is a directory is unreadable, not missing", async () => {
    const root = await scratch()
    await publishPlan(root, "0001-a", "---\nstatus: completed\n---\n")
    await mkdir(join(root, "docs/plans/STATUS.md"), { recursive: true })
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      own: "completed",
      completed: false,
      detail: `${PLAN_ROLLUP_RECORD} is unreadable (EISDIR)`,
    })
  })

  test("a STATUS.md whose frontmatter is not valid YAML is named, not reported statusless", async () => {
    const root = await scratch()
    await publishPlan(root, "0001-a", "---\nstatus: [completed\n---\n")
    await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
    expect(await readPlanStatusRecord(join(root, "docs/plans/0001-a"))).toEqual({
      kind: "unrecognized",
      invalid: expect.stringContaining("frontmatter is not valid YAML: "),
    })
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      completed: false,
      detail: expect.stringContaining("0001-a/STATUS.md frontmatter is not valid YAML: "),
    })
  })

  test.each([
    ["an empty", "---\n---\n"],
    ["a comment-only", "---\n# note\n---\n"],
  ])("%s frontmatter block is named as not a mapping, like the plan loader", async (_, text) => {
    const root = await scratch()
    await publishPlan(root, "0001-a", text)
    await board(root, "| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |")
    expect(await readPlanStatusRecord(join(root, "docs/plans/0001-a"))).toEqual({
      kind: "unrecognized",
      invalid: "frontmatter must be a mapping",
    })
    expect(await assessPlanCompletion(root, "0001-a")).toMatchObject({
      completed: false,
      detail: "0001-a/STATUS.md frontmatter must be a mapping",
    })
  })
})

describe("a board without a roll-up table gains one", () => {
  const SECOND_ROW = "| 0002 | 0002-b | ✅ Complete | 1/1 | — | [status](0002-b/STATUS.md) |"

  test("the first row starts a table after a blank line, and the next row joins it", async () => {
    const root = await scratch()
    const path = join(root, "docs", "plans", "STATUS.md")
    await mkdir(join(root, "docs", "plans"), { recursive: true })
    await writeFile(path, "# Plans\n\nNo plans yet.\n")
    await recordRollupRow(root, "0001-a", ROLLUP_COMPLETE, "1/1")
    await recordRollupRow(root, "0002-b", ROLLUP_COMPLETE, "1/1")
    expect(await readFile(path, "utf8")).toBe(
      `# Plans\n\nNo plans yet.\n\n${BOARD_HEADER}${NEW_ROW}\n${SECOND_ROW}\n`,
    )
  })

  test("a CRLF board gains a CRLF table, and an empty board a bare table", async () => {
    expect(await boardAfterAppend(crlf("# Plans\n\nNo plans yet.\n\n\n"))).toBe(
      crlf(`# Plans\n\nNo plans yet.\n\n${BOARD_HEADER}${NEW_ROW}\n`),
    )
    expect(await boardAfterAppend("")).toBe(`${BOARD_HEADER}${NEW_ROW}\n`)
  })
})

describe("roll-up table detection counts only inner cells", () => {
  const NARROW_TABLE =
    "| Icon | Meaning | Since | Owner |\n|---|---|---|---|\n| ✅ | done | v1 | host |\n"

  test("a four-column legend above the roll-up table neither receives nor supplies rows", async () => {
    const root = await scratch()
    const path = join(root, "docs", "plans", "STATUS.md")
    await mkdir(join(root, "docs", "plans"), { recursive: true })
    const legend = `${NARROW_TABLE}| 0003 | x | ✅ Complete | y |\n`
    await writeFile(path, `# Plans\n\n${legend}\n${BOARD_HEADER}${OTHER_ROW}\n`)
    await publishPlan(root, "0003-c", "---\nstatus: completed\n---\n")
    // The narrow row numbered 0003 is not a roll-up row, so the plan has none yet.
    expect(await assessPlanCompletion(root, "0003-c")).toMatchObject({ completed: false })
    await recordRollupRow(root, "0003-c", ROLLUP_COMPLETE, "1/1")
    expect(await readFile(path, "utf8")).toBe(
      `# Plans\n\n${legend}\n${BOARD_HEADER}${OTHER_ROW}\n| 0003 | 0003-c | ✅ Complete | 1/1 | — | [status](0003-c/STATUS.md) |\n`,
    )
    expect(await assessPlanCompletion(root, "0003-c")).toMatchObject({ completed: true })
  })
})

describe("an escaped pipe stays inside its roll-up cell", () => {
  const ESCAPED_ROW = "| 0004 | A \\| B | todo | 0/1 | — | [status](0004-d/STATUS.md) |"

  test("the row is rewritten with its title intact and read by its Status cell", async () => {
    const root = await scratch()
    await publishPlan(root, "0004-d", "---\nstatus: completed\n---\n")
    await board(root, ESCAPED_ROW)
    expect(await assessPlanCompletion(root, "0004-d")).toMatchObject({
      rollup: "todo",
      completed: false,
    })
    await recordRollupRow(root, "0004-d", ROLLUP_COMPLETE, "1/1")
    expect(await readFile(join(root, "docs/plans/STATUS.md"), "utf8")).toBe(
      `# Plans — roll-up board\n\n${BOARD_HEADER}| 0004 | A \\| B | ✅ Complete | 1/1 | — | [status](0004-d/STATUS.md) |\n`,
    )
    expect(await assessPlanCompletion(root, "0004-d")).toMatchObject({
      rollup: "completed",
      completed: true,
    })
  })

  test("a pipe after an escaped backslash still separates cells", async () => {
    const root = await scratch()
    await publishPlan(root, "0004-d", "---\nstatus: completed\n---\n")
    // `A \\` ends in an escaped backslash, so the following pipe closes the Title cell.
    await board(root, "| 0004 | A \\\\| ✅ Complete | 1/1 | — | [status](0004-d/STATUS.md) |")
    expect(await assessPlanCompletion(root, "0004-d")).toMatchObject({
      rollup: "completed",
      completed: true,
    })
  })
})
