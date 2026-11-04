import { describe, expect, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DEPENDS_ON_KEY, MERGED_AS_KEY } from "../src/externalKeys.ts"
import { loadPlan, validatePlan } from "../src/plan.ts"
import { landedTaskUpdates, readFrontmatter, withFrontmatter } from "../src/planFrontmatter.ts"
import { scratchDirectories } from "./execution.ts"
import {
  DONE_WHEN,
  type PacketFile,
  packetBody,
  packetFrontmatter,
  writePlanDirectory,
} from "./planFixture.ts"

/** Bytes in a SHA-1 object id, each spelled as two hex digits. */

const SHA1_HEX_BYTES = 20

const STATE_SECTION = /## State/u

const MISSING_PLAN_FILE = /PLAN\.md/u

const MISSING_STATUS_FILE = /STATUS\.md/u

const CYCLE_ISSUE = /cycle/u

const ID_MISMATCH_ISSUE = /does not match frontmatter id/u

const DUPLICATE_TASK_ID_ISSUE = /duplicate task id/u

const ALL_GATED_ISSUE = /every task is gated/u

const MERGED_AS_ISSUE = /merged_as/u

const MONOLITHIC_PLAN_ISSUE = /monolithic/u

const MULTIPLE_DONE_WHEN_ISSUE = /more than one/u

const STATUS_ENUM_ISSUE = /status must be one of/u

const UNKNOWN_DEPENDENCY_ISSUE = /unknown task 'nope'/u

const scratch = scratchDirectories("makina-plan-test-")

const TASK = (name: string, id: string, overrides: Record<string, string> = {}) => ({
  name,
  frontmatter: packetFrontmatter({ id, ...overrides }, [`src/${id}.rs`]),
  body: DONE_WHEN,
})

/** A minimal authored PLAN.md: authoring validation requires a stated objective. */

const DEFAULT_PLAN = "---\ntoolchains: [bun, git]\nobjective: test the plan\n---\n# scope\n"

/** Write a plan of `tasks`, whose `body` is each packet's `Done when:` proof sentence. */

async function makePlan(
  tasks: readonly PacketFile[],
  extra?: { architecture?: string; plan?: string },
): Promise<string> {
  const planDir = join(await scratch(), "docs", "plans", "0001-test")
  await writePlanDirectory(
    planDir,
    tasks.map((task) => ({ ...task, body: packetBody(task.body) })),
    { architecture: extra?.architecture, plan: extra?.plan ?? DEFAULT_PLAN },
  )
  return planDir
}

/** A directory that can be listed but whose entries cannot be inspected (read without search). */

describe("shared mutation paths", () => {
  const sharedTask = (id: string, overrides: Record<string, string> = {}) => {
    const task = TASK(`0101-${id}.md`, id, overrides)
    return { ...task, frontmatter: task.frontmatter.replace(`src/${id}.rs`, "src/shared.rs") }
  }

  test.each([
    ["forward", "[]", "[a]"],
    ["reverse", "[b]", "[]"],
  ])("accepts direct ordering in %s file order", async (_order, aDeps, bDeps) => {
    const planDir = await makePlan([
      sharedTask("a", { [DEPENDS_ON_KEY]: aDeps }),
      sharedTask("b", { [DEPENDS_ON_KEY]: bDeps }),
    ])
    expect((await validatePlan(planDir)).issues).toEqual([])
  })

  test("accepts transitive ordering", async () => {
    const planDir = await makePlan([
      sharedTask("a"),
      TASK("0102-b.md", "b", { [DEPENDS_ON_KEY]: "[a]" }),
      sharedTask("c", { [DEPENDS_ON_KEY]: "[b]" }),
    ])
    expect((await validatePlan(planDir)).issues).toEqual([])
  })

  test("rejects unordered claims even for completed tasks", async () => {
    const planDir = await makePlan([
      sharedTask("a", { status: "done", [MERGED_AS_KEY]: '"abc123"' }),
      sharedTask("b", { status: "done", [MERGED_AS_KEY]: '"def456"' }),
    ])
    expect((await validatePlan(planDir)).issues).toEqual([
      "tasks 'a' and 'b' both claim 'src/shared.rs' — two intern tasks may not list the same non-lockfile mutation path; sequence them with depends_on or split",
    ])
  })

  test("a shared prerequisite does not order sibling claims", async () => {
    const planDir = await makePlan([
      TASK("0101-base.md", "base"),
      sharedTask("a", { [DEPENDS_ON_KEY]: "[base]" }),
      sharedTask("b", { [DEPENDS_ON_KEY]: "[base]" }),
    ])
    expect((await validatePlan(planDir)).issues).toHaveLength(1)
  })

  test("invalid dependency graphs still fail closed", async () => {
    const cycle = await makePlan([
      sharedTask("a", { [DEPENDS_ON_KEY]: "[b]" }),
      sharedTask("b", { [DEPENDS_ON_KEY]: "[a]" }),
    ])
    await expect(loadPlan(cycle)).rejects.toThrow(CYCLE_ISSUE)
    const unknown = await makePlan([
      sharedTask("a", { [DEPENDS_ON_KEY]: "[nope]" }),
      sharedTask("b", { [DEPENDS_ON_KEY]: "[a]" }),
    ])
    await expect(loadPlan(unknown)).rejects.toThrow(UNKNOWN_DEPENDENCY_ISSUE)
  })
})

test("refuses missing layout documents", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "a")])
  await rm(join(planDir, "PLAN.md"))
  await expect(loadPlan(planDir)).rejects.toThrow(MISSING_PLAN_FILE)
  await writeFile(join(planDir, "PLAN.md"), "# scope\n")
  await rm(join(planDir, "STATUS.md"))
  await expect(loadPlan(planDir)).rejects.toThrow(MISSING_STATUS_FILE)
  await writeFile(join(planDir, "STATUS.md"), "# status\n")
  await rm(join(planDir, "tasks"), { recursive: true })
  await expect(loadPlan(planDir)).rejects.toThrow(MONOLITHIC_PLAN_ISSUE)
  expect((await validatePlan(await makePlan([]))).issues).toContain("plan has no task documents")
})

test("refuses missing architecture declarations", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "a")], {
    architecture: "# architecture\n\n## Invariants\n\nNone — none.\n",
  })
  await expect(loadPlan(planDir)).rejects.toThrow(STATE_SECTION)
})

test("refuses cycles", async () => {
  const planDir = await makePlan([
    TASK("0101-a.md", "a", { [DEPENDS_ON_KEY]: "[b]" }),
    TASK("0102-b.md", "b", { [DEPENDS_ON_KEY]: "[a]" }),
  ])
  await expect(loadPlan(planDir)).rejects.toThrow(CYCLE_ISSUE)
})

test("refuses unknown dependencies and duplicate ids", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "a", { [DEPENDS_ON_KEY]: "[nope]" })])
  await expect(loadPlan(planDir)).rejects.toThrow(UNKNOWN_DEPENDENCY_ISSUE)
  const planDir2 = await makePlan([TASK("0101-a.md", "a"), TASK("0102-a.md", "a")])
  await expect(loadPlan(planDir2)).rejects.toThrow(DUPLICATE_TASK_ID_ISSUE)
})

test("refuses all-gated plans but skips mixed gated tasks", async () => {
  const planDir = await makePlan([
    TASK("0101-a.md", "a", { gated: "true" }),
    TASK("0102-b.md", "b", { gated: "true" }),
  ])
  await expect(loadPlan(planDir)).rejects.toThrow(ALL_GATED_ISSUE)
  const planDir2 = await makePlan([
    TASK("0101-a.md", "a", { gated: "true" }),
    TASK("0102-b.md", "b"),
  ])
  const plan = await loadPlan(planDir2)
  expect(plan.tasks.filter((t) => t.gated)).toHaveLength(1)
})

test("refuses filename/frontmatter id mismatch and bad status", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "zzz")])
  await expect(loadPlan(planDir)).rejects.toThrow(ID_MISMATCH_ISSUE)
  const planDir2 = await makePlan([TASK("0101-a.md", "a", { status: "weird" })])
  await expect(loadPlan(planDir2)).rejects.toThrow(STATUS_ENUM_ISSUE)
})

test("done tasks must carry merged_as; missing or doubled Done when refused", async () => {
  const planDir = await makePlan([
    TASK("0101-a.md", "a", { status: "done", [MERGED_AS_KEY]: '""' }),
  ])
  await expect(loadPlan(planDir)).rejects.toThrow(MERGED_AS_ISSUE)
  const planDir2 = await makePlan([
    TASK("0101-a.md", "a", { status: "done", [MERGED_AS_KEY]: '"abc123"' }),
  ])
  const plan = await loadPlan(planDir2)
  expect(plan.tasks[0].status).toBe("done")
  const planDir3 = await makePlan([
    {
      name: "0101-a.md",
      frontmatter: TASK("0101-a.md", "a").frontmatter,
      body: "`cargo test -p a` passes\n- **Done when:** also this",
    },
  ])
  await expect(loadPlan(planDir3)).rejects.toThrow(MULTIPLE_DONE_WHEN_ISSUE)
})

test("landed task updates record done and a quoted landing commit that reads back exactly", () => {
  const oid = "ab".repeat(SHA1_HEX_BYTES)
  expect(landedTaskUpdates(oid)).toEqual({ status: "done", [MERGED_AS_KEY]: `"${oid}"` })
  const text = `---\nid: a\nstatus: todo\nmerged_as: ""\n---\n# body\n`
  const next = withFrontmatter(text, landedTaskUpdates(oid))
  expect(next).toBe(`---\nid: a\nstatus: done\nmerged_as: "${oid}"\n---\n# body\n`)
  expect(readFrontmatter(next)?.meta).toMatchObject({ status: "done", [MERGED_AS_KEY]: oid })
})
