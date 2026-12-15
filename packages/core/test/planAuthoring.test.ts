import { describe, expect, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DEPENDS_ON_KEY, MERGED_AS_KEY } from "../src/externalKeys.ts"
import { validatePlan } from "../src/plan.ts"
import { readFrontmatter, withFrontmatter } from "../src/planFrontmatter.ts"
import { packetFilenameId } from "../src/planStatus.ts"
import {
  juniorTaskIssues,
  MAX_TASK_BODY_CHARACTERS,
  MAX_TASK_TOUCHES,
  validateTaskGrain,
} from "../src/planTaskGrain.ts"
import { scratchDirectories } from "./execution.ts"
import {
  DONE_WHEN,
  type PacketFile,
  packetBody,
  packetFrontmatter,
  taskFixture,
  writePlanDirectory,
} from "./planFixture.ts"

/** Bytes in a SHA-1 object id, each spelled as two hex digits. */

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

describe("merged_as must be a recorded string", () => {
  /** Issues of the packet itself; an invalid packet also drops its invariant proof. */
  const packetIssues = (issues: string[]) =>
    issues.filter((issue) => issue.startsWith("0101-a.md:"))

  test.each(["1234567", "1234e56"])(
    "an unquoted numeric-looking OID %s is refused, not silently dropped",
    async (oid) => {
      const planDir = await makePlan([TASK("0101-a.md", "a", { [MERGED_AS_KEY]: oid })])
      const { plan, issues } = await validatePlan(planDir)
      expect(plan).toBeUndefined()
      expect(packetIssues(issues)).toEqual([
        "0101-a.md: merged_as must be a quoted string (landing commit OID)",
      ])
    },
  )

  test("a numeric OID on a done task reports the type, not a missing record", async () => {
    const planDir = await makePlan([
      TASK("0101-a.md", "a", { status: "done", [MERGED_AS_KEY]: "1234567" }),
    ])
    const { issues } = await validatePlan(planDir)
    expect(packetIssues(issues)).toEqual([
      "0101-a.md: merged_as must be a quoted string (landing commit OID)",
    ])
  })

  test("a bare merged_as key still means not landed", async () => {
    const todo = await makePlan([TASK("0101-a.md", "a", { [MERGED_AS_KEY]: "" })])
    expect((await validatePlan(todo)).issues).toEqual([])
    const done = await makePlan([TASK("0101-a.md", "a", { status: "done", [MERGED_AS_KEY]: "" })])
    expect(packetIssues((await validatePlan(done)).issues)).toEqual([
      "0101-a.md: status 'done' requires merged_as to record the landing commit",
    ])
  })
})

test("duplicate task depends_on entries are refused", async () => {
  const planDir = await makePlan([
    TASK("0101-a.md", "a"),
    TASK("0102-b.md", "b", { [DEPENDS_ON_KEY]: "[a, a]" }),
  ])
  const { plan, issues } = await validatePlan(planDir)
  expect(plan).toBeUndefined()
  expect(issues).toEqual(["0102-b.md: depends_on contains duplicate task ids"])
})

test("a missing ARCHITECTURE.md is one issue without missing-section noise", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "a")])
  await rm(join(planDir, "ARCHITECTURE.md"))
  const { issues } = await validatePlan(planDir)
  expect(issues).toContain("plan is missing ARCHITECTURE.md")
  expect(issues.some((issue) => issue.startsWith("ARCHITECTURE.md is missing"))).toBe(false)
  // The TASK fixture cites INV-1; an absent declaration source must not report it undeclared.
  expect(issues.some((issue) => issue.includes("does not declare"))).toBe(false)
})

test("a packet filename id follows the exact WWSS-task-id.md contract", () => {
  expect(packetFilenameId("0101-build-api.md")).toBe("build-api")
  expect(packetFilenameId("101-build-api.md")).toBeUndefined()
  expect(packetFilenameId("0101-Build.md")).toBeUndefined()
  expect(packetFilenameId("0101-build.md.bak")).toBeUndefined()
  expect(packetFilenameId("tasks/0101-build.md")).toBeUndefined()
})

describe("a fence closes only at a matching marker run", () => {
  /** Write one task packet with an exact body under the shared valid frontmatter. */
  async function issuesOf(body: string): Promise<string[]> {
    const task = TASK("0101-a.md", "a")
    const planDir = await makePlan([task])
    await writeFile(join(planDir, "tasks", task.name), `---\n${task.frontmatter}\n---\n${body}`)
    return (await validatePlan(planDir)).issues
  }

  const doneLine = `- **Done when:** ${DONE_WHEN}`

  test("a ``` example inside a ```` block stays fenced", async () => {
    const example = "````md\n```md\n- **Done when:** example only\n**Steps:**\n1. fake.\n```\n````"
    expect(await issuesOf(`# t\n\n**Steps:**\n1. step.\n\n${example}\n\n${doneLine}\n`)).toEqual([])
    // The fenced Steps example cannot stand in for a missing prose Steps section.
    expect(await issuesOf(`# t\n\n${example}\n\n${doneLine}\n`)).toContain(
      "0101-a.md: missing ordered '**Steps:**'",
    )
  })

  test("a ``` line inside a ~~~ block, and an info-string or shorter run, stay fenced", async () => {
    const example = "~~~md\n```\n- **Done when:** example only\n~~~~\n"
    expect(await issuesOf(`# t\n\n**Steps:**\n1. step.\n\n${example}\n${doneLine}\n`)).toEqual([])
    const nested = "````md\n```ts\n```\n- **Done when:** example only\n````\n"
    expect(await issuesOf(`# t\n\n**Steps:**\n1. step.\n\n${nested}\n${doneLine}\n`)).toEqual([])
  })

  test("an indented fence under a numbered step still opens and closes", async () => {
    const steps = "**Steps:**\n1. step.\n\n    ```sh\n    - **Done when:** example only\n    ```\n"
    expect(await issuesOf(`# t\n\n${steps}\n${doneLine}\n`)).toEqual([])
  })
})

describe("a multi-line frontmatter value is replaced whole", () => {
  test.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("a folded status block scalar (%s) becomes one canonical line", (_, eol) => {
    const text = ["---", "status: >-", "  todo", "", "  ", "id: a", "---", "body", ""].join(eol)
    const next = withFrontmatter(text, { status: "done" })
    expect(next).toBe(["---", "status: done", "", "  ", "id: a", "---", "body", ""].join(eol))
    expect(readFrontmatter(next)?.meta).toEqual({ status: "done", id: "a" })
  })

  test("interior blank lines are consumed only before a later indented line", () => {
    const text = "---\nmerged_as: |\n  a\n\n  b\n# note\nstatus: todo\n---\nbody"
    const next = withFrontmatter(text, { [MERGED_AS_KEY]: '"abc"' })
    expect(next).toBe('---\nmerged_as: "abc"\n# note\nstatus: todo\n---\nbody')
    expect(readFrontmatter(next)?.meta).toEqual({ [MERGED_AS_KEY]: "abc", status: "todo" })
  })
})

describe("authoring holds packet filenames to the strict id grammar", () => {
  test("'0101--a-.md' is refused when authoring and loads structurally", async () => {
    const task = TASK("0101--a-.md", "-a-")
    const planDir = await makePlan([task])
    const { plan, issues } = await validatePlan(planDir)
    expect(plan).toBeUndefined()
    expect(issues).toContain(
      "0101--a-.md: task filename id must be lowercase letters and digits in words joined by single hyphens",
    )
    const structural = await validatePlan(planDir, { authoring: false })
    expect(structural.issues).toEqual([])
    expect(structural.plan?.tasks.map((loaded) => loaded.id)).toEqual(["-a-"])
    expect(packetFilenameId("0101--a-.md")).toBe("-a-")
  })
})

test("junior-task bounds refuse broad, globbed, directory and oversized task packets", () => {
  const broad = taskFixture({
    id: "broad",
    touches: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"],
  })
  const globbed = taskFixture({ id: "globbed", touches: ["src/*.ts"] })
  const directory = taskFixture({ id: "directory", touches: ["src/core/"] })
  const oversized = taskFixture({ id: "oversized", body: "x".repeat(MAX_TASK_BODY_CHARACTERS + 1) })
  const exact = taskFixture({
    id: "exact",
    touches: ["src/a.ts"],
    body: "x".repeat(MAX_TASK_BODY_CHARACTERS),
  })
  expect(juniorTaskIssues([exact])).toEqual([])
  expect(juniorTaskIssues([broad])).toEqual([
    `task 'broad' claims 7 touches — more than ${MAX_TASK_TOUCHES} is too broad for one developer; split it`,
  ])
  expect(juniorTaskIssues([globbed])).toEqual([
    "task 'globbed' touch 'src/*.ts' is not one exact file; name each file the task edits",
  ])
  expect(juniorTaskIssues([directory])).toEqual([
    "task 'directory' touch 'src/core/' is not one exact file; name each file the task edits",
  ])
  expect(juniorTaskIssues([oversized])).toEqual([
    `task 'oversized' body is ${MAX_TASK_BODY_CHARACTERS + 1} characters — more than ${MAX_TASK_BODY_CHARACTERS} is too much for one developer; split it`,
  ])
})

test("junior-task bounds hold a chore to the exact-file rule alone, and a task to all three", () => {
  const crowded = ["a", "b", "c", "d", "e", "f", "g"].map((name) => `src/${name}.ts`)
  const body = "x".repeat(MAX_TASK_BODY_CHARACTERS + 1)
  const chore = taskFixture({ id: "chore", kind: "chore", touches: crowded, body })
  const globbed = taskFixture({ id: "globbed", kind: "chore", touches: ["src/*.ts"] })
  const directory = taskFixture({ id: "directory", kind: "chore", touches: ["src/core/"] })
  expect(juniorTaskIssues([chore])).toEqual([])
  expect(juniorTaskIssues([globbed])).toEqual([
    "task 'globbed' touch 'src/*.ts' is not one exact file; name each file the task edits",
  ])
  expect(juniorTaskIssues([directory])).toEqual([
    "task 'directory' touch 'src/core/' is not one exact file; name each file the task edits",
  ])
  expect(juniorTaskIssues([{ ...chore, kind: "task" }])).toHaveLength(2)
})

test("authoring validation holds a pending task to the junior-task bounds and a landed one to none", () => {
  const body = "x".repeat(MAX_TASK_BODY_CHARACTERS + 1)
  const pending = taskFixture({ id: "pending", body })
  const landed = taskFixture({ id: "landed", body, status: "done" })
  expect(validateTaskGrain([landed], true)).toEqual([])
  expect(validateTaskGrain([pending], true)).toEqual(juniorTaskIssues([pending]))
})

test("authoring validation enforces exact-file touches on chores while skipping size bounds", () => {
  const crowded = ["a", "b", "c", "d", "e", "f", "g"].map((name) => `src/${name}.ts`)
  const validChore = taskFixture({ id: "chore-ok", kind: "chore", touches: crowded })
  const globChore = taskFixture({ id: "chore-glob", kind: "chore", touches: ["src/*.ts"] })
  expect(validateTaskGrain([validChore], true)).toEqual([])
  expect(validateTaskGrain([globChore], true)).toEqual([
    "task 'chore-glob' touch 'src/*.ts' is not one exact file; name each file the task edits",
  ])
})
