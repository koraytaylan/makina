import { expect, spyOn, test } from "bun:test"
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { compareCodeUnits } from "../src/compare.ts"
import { DEPENDS_ON_KEY } from "../src/externalKeys.ts"
import { loadPlan, validatePlan } from "../src/plan.ts"
import { planStatusPath } from "../src/planPaths.ts"
import { normalizePlanStatus } from "../src/planStatus.ts"
import { MAX_PLAN_RECORD_BYTES } from "../src/status.ts"
import type { PlanStatus } from "../src/types.ts"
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

const LIST_ONLY_MODE = 0o600

const DIRECTORY_MODE = 0o755

test("validation and admission reject a status beyond the completion writer's byte limit", async () => {
  const dir = await makePlan([TASK("0101-a.md", "a")])
  const path = planStatusPath(dir)
  const oversized = "x".repeat(MAX_PLAN_RECORD_BYTES + 1)
  await writeFile(path, oversized)
  const issue = `STATUS.md exceeds ${MAX_PLAN_RECORD_BYTES} bytes`
  expect((await validatePlan(dir)).issues).toEqual([issue])
  await expect(loadPlan(dir)).rejects.toThrow(issue)
  expect(await readFile(path, "utf8")).toBe(oversized)
})

test("a plan child that cannot be inspected is named with its error code", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "a")])
  const notes = join(planDir, "notes")
  await mkdir(notes)
  await writeFile(join(notes, "draft.md"), "draft\n")
  await chmod(notes, LIST_ONLY_MODE)
  try {
    const { issues } = await validatePlan(planDir)
    expect(issues).toEqual([`plan path is unavailable: ${join(notes, "draft.md")} (EACCES)`])
  } finally {
    await chmod(notes, DIRECTORY_MODE)
  }
})

/** A directory whose entries can be reached but not listed (search without read). */
const SEARCH_ONLY_MODE = 0o300

test("an unlistable plan directory, top-level or nested, shares the unreadable message shape", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "a")])
  const notes = join(planDir, "notes")
  await mkdir(notes)
  await chmod(notes, SEARCH_ONLY_MODE)
  try {
    expect((await validatePlan(planDir)).issues).toEqual([
      `plan directory at ${notes} is unreadable (EACCES)`,
    ])
  } finally {
    await chmod(notes, DIRECTORY_MODE)
  }
  await chmod(planDir, SEARCH_ONLY_MODE)
  try {
    expect((await validatePlan(planDir)).issues).toEqual([
      `plan directory at ${planDir} is unreadable (EACCES)`,
    ])
  } finally {
    await chmod(planDir, DIRECTORY_MODE)
  }
})

test("loads a valid plan and validates the DAG", async () => {
  const planDir = await makePlan([
    TASK("0101-a.md", "a"),
    TASK("0102-b.md", "b", { [DEPENDS_ON_KEY]: "[a]" }),
  ])
  const plan = await loadPlan(planDir)
  expect(plan.slug).toBe("0001-test")
  expect(plan.tasks).toHaveLength(2)
  expect(plan.tasks[0].id).toBe("a")
  expect(plan.tasks[0].doneWhen).toContain("cargo test")
  expect(plan.tasks[1].dependsOn).toEqual(["a"])
})

test("orders task packets by code units, independently of locale collation", async () => {
  const names = ["0101-z.md", "0101-aa.md", "0101-d.md", "0101-ch.md"]
  const planDir = await makePlan(
    names.map((name) => TASK(name, name.slice("0101-".length, -".md".length))),
  )
  // A collation that reverses every comparison must not influence the order.
  const collate = spyOn(String.prototype, "localeCompare").mockImplementation(function (
    this: string,
    other: string,
  ) {
    return Number(this < other) - Number(this > other)
  })
  try {
    const plan = await loadPlan(planDir)
    expect(plan.tasks.map((task) => task.id)).toEqual(["aa", "ch", "d", "z"])
    expect(plan.tasks.map((task) => `0101-${task.id}.md`)).toEqual(
      [...names].sort(compareCodeUnits),
    )
  } finally {
    collate.mockRestore()
  }
})

test("treats planned as the canonical todo status", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "a", { status: "planned" })])
  const plan = await loadPlan(planDir)
  expect(plan.tasks[0].status).toBe("todo")
})

test.each<[unknown, PlanStatus | undefined]>([
  ["done", "completed"],
  ["complete", "completed"],
  ["Done", "completed"],
  [" COMPLETE ", "completed"],
  ["completed", "completed"],
  ["planned", "todo"],
  ["not started", "todo"],
  ["Not-Started", "todo"],
  ["not_started", "todo"],
  ["in progress", "in_progress"],
  ["in-progress", "in_progress"],
  ["finished", undefined],
  ["nonsense", undefined],
  [0, undefined],
  [null, undefined],
  [undefined, undefined],
])("plan status %p normalizes to %p", (value, expected) => {
  expect(normalizePlanStatus(value)).toBe(expected)
})

test("loads approval-bound task and integration proofs with location-assigned scope", async () => {
  const planDir = await makePlan(
    [TASK("0101-a.md", "a", { checks: '[{name: unit, command: "cargo test -p a"}]' })],
    {
      plan: '---\ntoolchains: [bun, git]\nobjective: Prove a\nchecks: [{name: group, command: "cargo test"}]\n---\n# Scope\n',
    },
  )
  const plan = await loadPlan(planDir)
  expect(plan.tasks[0].checks).toEqual([
    { name: "unit", command: "cargo test -p a", scope: "task" },
  ])
  expect(plan.checks).toEqual([{ name: "group", command: "cargo test", scope: "integration" }])
})

test("invalid task and integration proof declarations are structural authoring issues", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "a", { checks: "[]" })], {
    plan: '---\nchecks: [{name: group, command: "true"}]\n---\n# Scope\n',
  })
  const result = await validatePlan(planDir)
  expect(result.plan).toBeUndefined()
  expect(result.issues).toContain(
    "PLAN.md: checks[0] (group) must prove an outcome, not run a no-op command",
  )
  expect(result.issues).toContain(
    "0101-a.md: checks must be a non-empty list of named executable proofs",
  )
})
