import { describe, expect, spyOn, test } from "bun:test"
import { chmod, mkdir, rm, writeFile } from "node:fs/promises"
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
import { DEPENDS_ON_KEY, MERGED_AS_KEY, SETUP_CHECKS_KEY } from "../src/externalKeys.ts"
import {
  approveCommandPrefixPattern,
  commandArgument,
  frontmatterHeaderPattern,
  implementCommandPrefixPattern,
  initCommandPrefixPattern,
  planCommandPrefixPattern,
  repairCommandPrefixPattern,
  stopPlanCommandPrefixPattern,
} from "../src/patterns.ts"
import {
  juniorTaskIssues,
  landedTaskUpdates,
  loadPlan,
  MAX_TASK_BODY_CHARACTERS,
  MAX_TASK_TOUCHES,
  normalizePlanStatus,
  packetFilenameId,
  readFrontmatter,
  validatePlan,
  withFrontmatter,
  withFrontmatterBlock,
} from "../src/plan.ts"
import type { PlanStatus } from "../src/types.ts"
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
const SHA1_HEX_BYTES = 20
const STATE_SECTION = /## State/u
const MISSING_PLAN_FILE = /PLAN\.md/u
const MISSING_STATUS_FILE = /STATUS\.md/u
const FRONTMATTER_WRAPPED_BODY = /^---\n.*\n---\nbody$/su
const CYCLE_ISSUE = /cycle/u
const DEPENDS_ON_LIST_ISSUE = /depends_on must be a list of plan slugs/u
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
const LIST_ONLY_MODE = 0o600
const DIRECTORY_MODE = 0o755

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
    expect(plan.tasks.map((task) => `0101-${task.id}.md`)).toEqual([...names].sort())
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

describe("frontmatter updates", () => {
  test("updates fields in place", () => {
    const text = `---\nid: a\nstatus: todo\nmerged_as: ""\n---\n# body\n`
    const next = withFrontmatter(text, { status: "done", [MERGED_AS_KEY]: '"abc"' })
    expect(next).toContain("status: done")
    expect(next).toContain('merged_as: "abc"')
    expect(next).not.toContain("status: todo")
  })

  test("preserves replacement-pattern sequences byte for byte", () => {
    const check = "printf $'a\\n' && echo $$ $& $` done"
    const body = "# body with $' and $$\n"
    const text = `---\nid: a\nstatus: todo\nchecks: [{name: unit, command: "${check}"}]\n---\n${body}`
    const next = withFrontmatter(text, { status: "done", [MERGED_AS_KEY]: '"$&$$"' })
    expect(next).toBe(
      `---\nid: a\nstatus: done\nchecks: [{name: unit, command: "${check}"}]\nmerged_as: "$&$$"\n---\n${body}`,
    )
  })

  test("a key is matched literally, not as a pattern", () => {
    const next = withFrontmatter("---\nmergedXas: keep\n---\n", { "merged.as": "new" })
    expect(next).toBe("---\nmergedXas: keep\nmerged.as: new\n---\n")
  })

  test("only an exact `---` line closes the block", () => {
    const text = "---\nid: a\n---x: 1\nstatus: pending\n---\nbody"
    expect(readFrontmatter(text)).toEqual({
      meta: { id: "a", "---x": 1, status: "pending" },
      body: "body",
    })
    expect(withFrontmatter(text, { status: "done" })).toBe(
      "---\nid: a\n---x: 1\nstatus: done\n---\nbody",
    )
    expect(readFrontmatter("no block")).toBeUndefined()
    expect(() => readFrontmatter("---\n- a\n---\n")).toThrow("mapping")
  })

  test("appends unknown fields at the end of the block", () => {
    const text = "---\nid: a\n---\nbody"
    const next = withFrontmatter(text, { gated: "false" })
    expect(next).toContain("gated: false")
    expect(next).toMatch(FRONTMATTER_WRAPPED_BODY)
  })

  test("a CRLF record keeps CRLF line endings when a key is replaced or appended", () => {
    const text = "---\r\nid: x\r\nstatus: todo\r\n---\r\nbody\r\n"
    expect(withFrontmatter(text, { status: "done" })).toBe(
      "---\r\nid: x\r\nstatus: done\r\n---\r\nbody\r\n",
    )
    expect(withFrontmatter(text, { [MERGED_AS_KEY]: '"abc"' })).toBe(
      '---\r\nid: x\r\nstatus: todo\r\nmerged_as: "abc"\r\n---\r\nbody\r\n',
    )
  })

  test("an immediately closed CRLF block opens with CRLF line endings", () => {
    expect(withFrontmatter("---\r\n---\r\nbody\r\n", { id: "a", status: "done" })).toBe(
      "---\r\nid: a\r\nstatus: done\r\n---\r\nbody\r\n",
    )
  })
})

test("a block-less document gains one host-shaped block in its own line ending", () => {
  expect(withFrontmatterBlock("# T\nbody\n", { status: "done" }, "\n")).toBe(
    "---\nstatus: done\n---\n# T\nbody\n",
  )
  expect(withFrontmatterBlock("# T\r\n", { status: "done", [MERGED_AS_KEY]: '"a"' }, "\r\n")).toBe(
    '---\r\nstatus: done\r\nmerged_as: "a"\r\n---\r\n# T\r\n',
  )
  expect(withFrontmatterBlock("# T\n", {}, "\n")).toBe("# T\n")
  const framed = "---\nid: a\nstatus: todo\n---\nbody"
  expect(withFrontmatterBlock(framed, { status: "done" }, "\r\n")).toBe(
    withFrontmatter(framed, { status: "done" }),
  )
})

test("a quoted key is replaced by one canonical bare line, never duplicated", () => {
  for (const quoted of ['"status"', "'status'"]) {
    const next = withFrontmatter(`---\nid: a\n${quoted} : todo\n---\nb`, { status: "done" })
    expect(next).toBe("---\nid: a\nstatus: done\n---\nb")
    expect(readFrontmatter(next)?.meta).toEqual({ id: "a", status: "done" })
  }
  // A quoted spelling of a different key is untouched.
  expect(withFrontmatter('---\n"statuses": x\n---\nb', { status: "done" })).toBe(
    '---\n"statuses": x\nstatus: done\n---\nb',
  )
})

describe("empty frontmatter blocks", () => {
  test("an immediately closed block is empty frontmatter, never closed by a later rule", () => {
    // Recognized as a block (not missing), it is held to the same mapping rule as a blank block.
    for (const text of ["---\n---\nbody", "---\r\n---\r\nbody", "---\n---", "---\n\n---\n"]) {
      expect(() => readFrontmatter(text)).toThrow("mapping")
    }
    // A Markdown horizontal rule after an empty block stays body content.
    const ruled = "---\n---\nbody\n---\nmore"
    expect(frontmatterHeaderPattern.exec(ruled)?.[0]).toBe("---\n---\n")
    expect(frontmatterHeaderPattern.exec(ruled)?.groups?.frontmatter).toBeUndefined()
    expect(frontmatterHeaderPattern.exec("---\na: 1\n---\nx")?.groups?.frontmatter).toBe("a: 1")
    expect(withFrontmatter(ruled, { status: "done" })).toBe(
      "---\nstatus: done\n---\nbody\n---\nmore",
    )
    expect(withFrontmatter("---\n---\nbody", { id: "a", status: "done" })).toBe(
      "---\nid: a\nstatus: done\n---\nbody",
    )
    expect(withFrontmatter(ruled, {})).toBe(ruled)
  })
})

describe("plan-level frontmatter (PLAN.md)", () => {
  const PlanDoc = (frontmatter: string): string => `---\n${frontmatter}\n---\n# scope\n`

  test("reads depends_on and status from PLAN.md frontmatter", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], {
      plan: PlanDoc("objective: build a thing\ndepends_on: [0001-base]\nstatus: completed"),
    })
    const plan = await loadPlan(planDir)
    expect(plan.dependsOn).toEqual(["0001-base"])
    expect(plan.status).toBe("completed")
  })

  test("a plan without PLAN.md frontmatter defaults to todo with no dependencies", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], { plan: "# scope\n" })
    const plan = await loadPlan(planDir)
    expect(plan.dependsOn).toEqual([])
    expect(plan.status).toBe("todo")
  })

  test("refuses a malformed plan status and a non-list depends_on", async () => {
    const badStatus = await makePlan([TASK("0101-a.md", "a")], {
      plan: PlanDoc("status: whenever"),
    })
    await expect(loadPlan(badStatus)).rejects.toThrow(STATUS_ENUM_ISSUE)
    const badDeps = await makePlan([TASK("0101-a.md", "a")], {
      plan: PlanDoc("depends_on: 3"),
    })
    await expect(loadPlan(badDeps)).rejects.toThrow(DEPENDS_ON_LIST_ISSUE)
  })
})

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

describe("malformed frontmatter and proof fields", () => {
  test("a comment-only frontmatter block is not a mapping, not invalid YAML", async () => {
    const planDir = await makePlan([{ ...TASK("0101-a.md", "a"), frontmatter: "# comment" }], {
      plan: "---\n# comment\n---\n# scope\n",
    })
    const { issues } = await validatePlan(planDir)
    expect(issues).toEqual(
      expect.arrayContaining([
        "PLAN.md: frontmatter must be a mapping",
        "0101-a.md: frontmatter must be a mapping",
      ]),
    )
    expect(issues.some((issue) => issue.includes("not valid YAML"))).toBe(false)
  })

  test("unparsable frontmatter is still reported as invalid YAML", async () => {
    const planDir = await makePlan([{ ...TASK("0101-a.md", "a"), frontmatter: "id: [a" }], {
      plan: "---\nstatus: [todo\n---\n# scope\n",
    })
    const { issues } = await validatePlan(planDir)
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.stringContaining("PLAN.md: frontmatter is not valid YAML: "),
        expect.stringContaining("0101-a.md: frontmatter is not valid YAML: "),
      ]),
    )
  })

  test("invalid checks, setup_checks and role are reported separately", async () => {
    const planDir = await makePlan([
      TASK("0101-a.md", "a", { checks: "[]", [SETUP_CHECKS_KEY]: "3", role: "boss" }),
    ])
    const { issues } = await validatePlan(planDir)
    expect(issues.filter((issue) => issue.startsWith("0101-a.md:"))).toEqual([
      "0101-a.md: checks must be a non-empty list of named executable proofs",
      "0101-a.md: setup_checks must be a non-empty list of named executable proofs",
      "0101-a.md: role must be developer or architect",
    ])
  })
})

describe("unknown frontmatter keys", () => {
  test.each(["depend_on", "touch", "check"])(
    "a misspelled task key '%s' is an authoring issue",
    async (key) => {
      const planDir = await makePlan([TASK("0101-a.md", "a", { [key]: "[x]" })])
      const { plan, issues } = await validatePlan(planDir)
      expect(plan).toBeUndefined()
      expect(issues).toEqual([
        expect.stringMatching(new RegExp(`^0101-a\\.md: unknown frontmatter key '${key}'`, "u")),
        "invariant 'INV-1' is declared but no task's Done when proves it",
      ])
    },
  )

  test("a misspelled PLAN.md key is an authoring issue", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], {
      plan: '---\ntoolchains: [bun, git]\nobjective: Prove a\npreflight_check: [{name: p, command: "cargo test"}]\n---\n',
    })
    const { issues } = await validatePlan(planDir)
    expect(issues).toHaveLength(1)
    expect(issues[0]).toStartWith("PLAN.md: unknown frontmatter key 'preflight_check'")
  })

  test("structural loading still accepts an approved plan with an extra key", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a", { owner: "team" })], {
      plan: "---\ntoolchains: [bun, git]\nobjective: Prove a\nnotes: legacy\n---\n",
    })
    expect((await loadPlan(planDir)).tasks[0].id).toBe("a")
    expect((await validatePlan(planDir, { authoring: false })).issues).toEqual([])
  })
})

describe("unknown keys inside proof entries", () => {
  test("a misspelled key inside a PLAN.md proof entry is an authoring issue", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], {
      plan: '---\ntoolchains: [bun, git]\nobjective: Prove a\nchecks: [{name: c, command: "cargo test", scope: integration}]\npreflight_checks: [{name: p, command: "cargo check"}, {name: q, command: "cargo test", timout_ms: 600000}]\nsetup_checks: [{name: s, command: "cargo fetch", input: [Cargo.lock]}]\n---\n',
    })
    const { plan, issues } = await validatePlan(planDir)
    expect(plan).toBeUndefined()
    expect(issues).toEqual([
      "PLAN.md: preflight_checks[1]: unknown key 'timout_ms' (allowed keys: name, command, scope, inputs, timeout_ms) — a misspelled key silently drops its constraint",
      "PLAN.md: setup_checks[0]: unknown key 'input' (allowed keys: name, command, scope, inputs, timeout_ms) — a misspelled key silently drops its constraint",
    ])
  })

  test("a misspelled key inside a task packet proof entry is an authoring issue", async () => {
    const planDir = await makePlan([
      TASK("0101-a.md", "a", {
        checks: '[{name: t, command: "cargo test -p a", timeout_ms: 1000, inputs: [src/**]}]',
        [SETUP_CHECKS_KEY]: '[{name: s, command: "cargo fetch", scopes: task}]',
      }),
    ])
    const { issues } = await validatePlan(planDir)
    expect(issues.filter((issue) => issue.startsWith("0101-a.md:"))).toEqual([
      "0101-a.md: setup_checks[0]: unknown key 'scopes' (allowed keys: name, command, scope, inputs, timeout_ms) — a misspelled key silently drops its constraint",
    ])
  })

  test("structural loading keeps a proof entry with an extra key loadable", async () => {
    const planDir = await makePlan(
      [TASK("0101-a.md", "a", { checks: '[{name: t, command: "cargo test -p a", note: x}]' })],
      {
        plan: '---\ntoolchains: [bun, git]\nobjective: Prove a\nchecks: [{name: c, command: "cargo test", owner: x}]\n---\n',
      },
    )
    expect((await loadPlan(planDir)).tasks[0].checks?.[0].name).toBe("t")
    expect((await validatePlan(planDir, { authoring: false })).issues).toEqual([])
  })
})

describe("document structure is read from prose, not substrings", () => {
  const architecture = (invariants: string) =>
    `# architecture\n\n${invariants}\n\n## State\n\nNone — nothing.\n\n## Untrusted inputs\n\nNone — nothing.\n`
  const row = "| id | invariant |\n|---|---|\n| INV-1 | it works |"

  test.each([
    ["an H3 heading", `### Invariants\n\n${row}`],
    ["a fenced heading", `\`\`\`md\n## Invariants\n\`\`\`\n\n${row}`],
    ["a longer word", `## Invariantsish\n\n${row}`],
  ])("%s does not declare Invariants", async (_label, invariants) => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], {
      architecture: architecture(invariants),
    })
    expect((await validatePlan(planDir)).issues).toContain(
      "ARCHITECTURE.md is missing the '## Invariants' declaration",
    )
  })

  test("invariant rows outside the Invariants section are not declarations", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a", {})], {
      architecture: `${architecture(`## Invariants\n\n${row}`)}\n## Notes\n\n| INV-2 | elsewhere |\n`,
    })
    expect((await validatePlan(planDir)).issues).toEqual([])
  })

  test("a qualified section heading still declares it", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], {
      architecture: architecture(`## Invariants (host-enforced)\n\n${row}`),
    })
    expect((await validatePlan(planDir)).issues).toEqual([])
  })
})

describe("proof-field errors name the authored key", () => {
  test("PLAN.md preflight and setup check errors name their own field", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], {
      plan: '---\npreflight_checks: [{name: "", command: "bun test"}]\nsetup_checks: [{name: s, command: "true"}]\n---\n# Scope\n',
    })
    const { issues } = await validatePlan(planDir)
    expect(issues).toContain("PLAN.md: preflight_checks[0] needs a non-empty name")
    expect(issues).toContain(
      "PLAN.md: setup_checks[0] (s) must prove an outcome, not run a no-op command",
    )
    expect(issues.some((issue) => issue.includes(": checks"))).toBe(false)
  })
})

describe("task body structure ignores fenced examples", () => {
  /** Write one task packet with an exact body under the shared valid frontmatter. */
  async function planWithBody(body: string): Promise<string> {
    const task = TASK("0101-a.md", "a")
    const planDir = await makePlan([task])
    await writeFile(join(planDir, "tasks", task.name), `---\n${task.frontmatter}\n---\n${body}`)
    return planDir
  }

  test("a Done when only inside a fence is missing", async () => {
    const planDir = await planWithBody(
      "# title\n\n**Steps:**\n1. step.\n\n```md\n- **Done when:** `cargo test -p a` passes. [INV-1]\n```\n",
    )
    const { plan, issues } = await validatePlan(planDir)
    expect(plan).toBeUndefined()
    expect(issues).toContain("0101-a.md: missing a '- **Done when:**' criterion")
  })

  test("a fenced Done when example does not count as a second criterion", async () => {
    const planDir = await planWithBody(
      "# title\n\n**Steps:**\n1. step.\n\n```md\n- **Done when:** example only\n```\n\n- **Done when:** `cargo test -p a` passes and proves the module. [INV-1]\n",
    )
    const { plan, issues } = await validatePlan(planDir)
    expect(issues).toEqual([])
    expect(plan?.tasks[0].doneWhen).toContain("cargo test -p a")
  })

  test("a fenced '# comment' cannot end Steps and hide extra steps", async () => {
    const steps = Array.from({ length: 8 }, (_, index) => `${index + 1}. step.`).join("\n")
    const planDir = await planWithBody(
      `# title\n\n**Steps:**\n\n\`\`\`sh\n# comment\nrun\n\`\`\`\n\n${steps}\n\n- **Done when:** \`cargo test -p a\` passes and proves the module. [INV-1]\n`,
    )
    const { plan, issues } = await validatePlan(planDir)
    expect(plan).toBeUndefined()
    expect(issues).toContain("task 'a' has 8 numbered steps — more than 6 is too coarse; split it")
  })

  test("Steps only inside a fence are missing", async () => {
    const planDir = await planWithBody(
      "# title\n\n```md\n**Steps:**\n1. step.\n```\n\n- **Done when:** `cargo test -p a` passes and proves the module. [INV-1]\n",
    )
    const { issues } = await validatePlan(planDir)
    expect(issues).toContain("0101-a.md: missing ordered '**Steps:**'")
  })
})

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
