import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { MERGED_AS_KEY } from "../src/externalKeys.ts"
import { frontmatterHeaderPattern } from "../src/patterns.ts"
import { loadPlan } from "../src/plan.ts"
import { readFrontmatter, withFrontmatter, withFrontmatterBlock } from "../src/planFrontmatter.ts"
import { scratchDirectories } from "./execution.ts"
import {
  DONE_WHEN,
  type PacketFile,
  packetBody,
  packetFrontmatter,
  writePlanDirectory,
} from "./planFixture.ts"

/** Bytes in a SHA-1 object id, each spelled as two hex digits. */

const FRONTMATTER_WRAPPED_BODY = /^---\n.*\n---\nbody$/su

const DEPENDS_ON_LIST_ISSUE = /depends_on must be a list of plan slugs/u

const STATUS_ENUM_ISSUE = /status must be one of/u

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
  const planDocument = (frontmatter: string): string => `---\n${frontmatter}\n---\n# scope\n`

  test("reads depends_on and status from PLAN.md frontmatter", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], {
      plan: planDocument("objective: build a thing\ndepends_on: [0001-base]\nstatus: completed"),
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
      plan: planDocument("status: whenever"),
    })
    await expect(loadPlan(badStatus)).rejects.toThrow(STATUS_ENUM_ISSUE)
    const badDeps = await makePlan([TASK("0101-a.md", "a")], {
      plan: planDocument("depends_on: 3"),
    })
    await expect(loadPlan(badDeps)).rejects.toThrow(DEPENDS_ON_LIST_ISSUE)
  })
})
