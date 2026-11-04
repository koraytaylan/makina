import { describe, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  APPROVE_COMMAND_NAME,
  IMPLEMENT_COMMAND_NAME,
  INIT_COMMAND_TEXT,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  STOP_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
} from "../src/commandText.ts"
import { DEPENDS_ON_KEY } from "../src/externalKeys.ts"
import {
  approveCommandPrefixPattern,
  commandArgument,
  implementCommandPrefixPattern,
  initCommandPrefixPattern,
  planCommandPrefixPattern,
  repairCommandPrefixPattern,
  stopPlanCommandPrefixPattern,
} from "../src/patterns.ts"
import { loadPlan, validatePlan } from "../src/plan.ts"
import { scratchDirectories } from "./execution.ts"
import {
  DONE_WHEN,
  type PacketFile,
  packetBody,
  packetFrontmatter,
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

describe("command prefixes", () => {
  test.each([
    [implementCommandPrefixPattern, `/${IMPLEMENT_COMMAND_NAME}`, ""],
    [implementCommandPrefixPattern, `${IMPLEMENT_COMMAND_NAME} 12`, "12"],
    [planCommandPrefixPattern, `/${PLAN_COMMAND_NAME}`, ""],
    [planCommandPrefixPattern, `/${PLAN_COMMAND_NAME} add retries`, "add retries"],
    [approveCommandPrefixPattern, `/${APPROVE_COMMAND_NAME}`, ""],
    [approveCommandPrefixPattern, `/${APPROVE_COMMAND_NAME} plans/x`, "plans/x"],
    [approveCommandPrefixPattern, "/makina-approvefoo", "/makina-approvefoo"],
    [
      planCommandPrefixPattern,
      `/${APPROVE_COMMAND_NAME} plans/x`,
      `/${APPROVE_COMMAND_NAME} plans/x`,
    ],
    [implementCommandPrefixPattern, "/makina-implementx", "/makina-implementx"],
    [initCommandPrefixPattern, `/${INIT_COMMAND_TEXT.name} fresh`, "fresh"],
    [initCommandPrefixPattern, "/makina-initfoo", "/makina-initfoo"],
    [stopPlanCommandPrefixPattern, `/${STOP_PLAN_COMMAND_TEXT.name} 1`, "1"],
    [stopPlanCommandPrefixPattern, "/MAKINA-STOP-PLAN 1", "1"],
    [stopPlanCommandPrefixPattern, `/${STOP_COMMAND_NAME} 1`, `/${STOP_COMMAND_NAME} 1`],
  ])("%p strips %p to %p", (pattern, text, argument) => {
    expect(commandArgument(text, pattern)).toBe(argument)
  })

  test.each([
    [undefined, ""],
    ["", ""],
    ["   ", ""],
    [`  /${REPAIR_COMMAND_NAME}   fix plan x \n`, "fix plan x"],
    [`/${REPAIR_COMMAND_NAME}\tfix x\n\nkeep y`, "fix x\n\nkeep y"],
    ["  unrelated text  ", "unrelated text"],
  ])("the repair argument of %p is %p", (text, argument) => {
    expect(commandArgument(text, repairCommandPrefixPattern)).toBe(argument)
  })
})

describe("unreadable plan inputs are issues, not exceptions", () => {
  test("a plan path that is a regular file", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")])
    const file = join(planDir, "PLAN.md")
    expect((await validatePlan(file)).issues).toEqual([`plan path is not a directory: ${file}`])
  })

  test("a missing plan directory is reported as not found", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")])
    const missing = join(planDir, "missing")
    expect((await validatePlan(missing)).issues).toEqual([`plan directory not found: ${missing}`])
  })

  test("a plan path below a regular file is not a directory", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")])
    const below = join(planDir, "PLAN.md", "child")
    expect((await validatePlan(below)).issues).toEqual([`plan path is not a directory: ${below}`])
  })

  test("a PLAN.md that is a directory", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")])
    await rm(join(planDir, "PLAN.md"))
    await mkdir(join(planDir, "PLAN.md"))
    const { plan, issues } = await validatePlan(planDir)
    expect(plan).toBeUndefined()
    expect(issues).toEqual(["PLAN.md is unreadable (EISDIR)"])
  })

  test("a task document that is a directory", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")])
    await mkdir(join(planDir, "tasks", "0102-b.md"))
    const { plan, issues } = await validatePlan(planDir)
    expect(plan).toBeUndefined()
    expect(issues).toEqual(["0102-b.md: task document is unreadable (EISDIR)"])
  })

  test("a tasks entry that is a file", async () => {
    const planDir = await makePlan([])
    await rm(join(planDir, "tasks"), { recursive: true })
    await writeFile(join(planDir, "tasks"), "")
    expect((await validatePlan(planDir)).issues).toContain("tasks/ is unreadable (ENOTDIR)")
  })

  test("scope is the same PLAN.md text that supplied the metadata", async () => {
    const text = "---\nstatus: in_progress\n---\n# scope\n"
    const planDir = await makePlan([TASK("0101-a.md", "a")], { plan: text })
    const plan = await loadPlan(planDir)
    expect(plan.scope).toBe(text)
    expect(plan.status).toBe("in_progress")
  })
})

test("a cycle reports only its members, once", async () => {
  const planDir = await makePlan([
    TASK("0101-c.md", "c", { [DEPENDS_ON_KEY]: "[a]" }),
    TASK("0102-a.md", "a", { [DEPENDS_ON_KEY]: "[b]" }),
    TASK("0103-b.md", "b", { [DEPENDS_ON_KEY]: "[a]" }),
  ])
  const cycles = (await validatePlan(planDir)).issues.filter((issue) => issue.includes("cycle"))
  expect(cycles).toEqual(["dependency cycle: a -> b -> a"])
})

describe("independent task metadata issues", () => {
  test("a bad filename does not hide metadata, body or proof issues", async () => {
    const task = TASK("bad.md", "a", { status: "weird", role: "boss" })
    const planDir = await makePlan([{ ...task, body: "x" }])
    const { issues } = await validatePlan(planDir)
    expect(issues).toEqual(
      expect.arrayContaining([
        "bad.md: task filename must be WWSS-task-id.md",
        expect.stringContaining("bad.md: status must be one of"),
        "bad.md: the Done when does not name an in-repo observation",
        "bad.md: role must be developer or architect",
      ]),
    )
  })

  test("a missing id still reports every other field", async () => {
    const task = TASK("0101-a.md", "a", { kind: "big", gated: "maybe" })
    const planDir = await makePlan([
      { ...task, frontmatter: task.frontmatter.replace("id: a\n", "") },
    ])
    const { issues } = await validatePlan(planDir)
    expect(issues.filter((issue) => issue.startsWith("0101-a.md:"))).toEqual([
      "0101-a.md: frontmatter needs an id",
      "0101-a.md: kind must be 'task' or 'chore'",
      "0101-a.md: gated must be a boolean",
    ])
  })

  test("a present but numeric id is not reported as missing", async () => {
    const task = TASK("0101-a.md", "a")
    const planDir = await makePlan([
      { ...task, frontmatter: task.frontmatter.replace("id: a\n", "id: 0101\n") },
    ])
    const { issues } = await validatePlan(planDir)
    expect(issues.filter((issue) => issue.startsWith("0101-a.md:"))).toEqual([
      "0101-a.md: frontmatter id must be a non-empty string (quote numeric ids)",
    ])
  })
})
