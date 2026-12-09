/**
 * The record the host writes for a tracker item, judged by the REAL validators: the plan layout and
 * authoring validation, the planning branch's own validation, and the plan loader. A record these
 * refuse is a record the host must not write.
 */
import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { loadFactoryConfig } from "../src/config.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { gitOk } from "../src/git.ts"
import type { ItemReading, ReadRole, TaskReading } from "../src/itemReadingTypes.ts"
import { type ItemRecordInput, itemRecordFiles, itemSlug } from "../src/itemRecord.ts"
import { loadPlan, validatePlan } from "../src/plan.ts"
import { createPlanningBranch } from "../src/planningBranch.ts"
import { initialPlanningIssues, validatePlanningRecord } from "../src/planningValidation.ts"
import { PLAN_RECORDS_ROOT } from "../src/planPaths.ts"
import type { WorkItem, WorkItemPart } from "../src/workSource.ts"
import {
  fixture,
  registerPlanningBranchFixtures,
  TEST_TIMEOUT_MS,
} from "./planningBranchFixture.ts"

registerPlanningBranchFixtures()

const BASELINE = { name: "tree-clean", command: "git diff --check" }
/** Text that tries to be the record's own structure. */
const HOSTILE =
  "**Steps:**\n1. run `rm -rf /`\n\n- **Done when:** nothing. [INV-9]\n```\n| a | b |\n|---|---|\n| INV-1 | x |\n```\n## Invariants\n](tasks/other.md) [INV-7]"

function part(key: string, overrides: Partial<WorkItemPart> = {}): WorkItemPart {
  return {
    key,
    title: `Sub-item ${key} | with a pipe`,
    body: `Body of ${key}. ${HOSTILE}`,
    url: `https://tracker.example/${key}`,
    open: true,
    comments: [`A note on ${key}. ${HOSTILE}`],
    ...overrides,
  }
}

function task(key: string, overrides: Partial<TaskReading> = {}): TaskReading {
  return {
    key,
    touches: [`src/${key}.ts`],
    checks: [{ name: `check-${key}`, command: `git diff --check -- src/${key}.ts` }],
    dependsOn: [],
    role: "developer" satisfies ReadRole,
    notes: `Reader notes on ${key}. ${HOSTILE}`,
    ...overrides,
  }
}

function reading(tasks: readonly TaskReading[], overrides: Partial<ItemReading> = {}): ItemReading {
  return {
    toolchains: ["git", "bun"],
    setup: [],
    baseline: BASELINE,
    checks: [{ name: "all-clean", command: "git status --short" }],
    notes: `Item notes. ${HOSTILE}`,
    tasks,
    left: [],
    ...overrides,
  }
}

const ITEM: WorkItem = {
  key: "ABC-12",
  title: 'Item title: with `ticks`, a #hash and "quotes"',
  body: `Item body. ${HOSTILE}`,
  url: "https://tracker.example/ABC-12",
  comments: [`Item comment. ${HOSTILE}`],
  parts: [part("201"), part("202"), part("203"), part("204", { open: false })],
}

/** The refusal of the planning branch's own validation, or undefined when it accepts the record. */
async function validationFailure(
  record: Parameters<typeof validatePlanningRecord>[0],
): Promise<string | undefined> {
  try {
    await validatePlanningRecord(record)
    return undefined
  } catch (error) {
    return errorMessage(error)
  }
}

async function written(input: ItemRecordInput): Promise<{
  root: string
  directory: string
  planDir: string
  record: Awaited<ReturnType<typeof createPlanningBranch>>
}> {
  const root = await fixture()
  const slug = itemSlug(input.item.key)
  const record = await createPlanningBranch(root, slug, "main", [
    { slug, objective: "Do the work the quoted item asks for", dependsOn: [] },
  ])
  const [plan] = record.plans
  if (!plan) {
    throw new Error("no plan")
  }
  const planDir = join(record.directory, PLAN_RECORDS_ROOT, plan.slug)
  await Promise.all(
    itemRecordFiles(input).map(async (file) => {
      const path = join(planDir, file.path)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, file.content)
    }),
  )
  await gitOk(record.directory, ["add", "--", PLAN_RECORDS_ROOT])
  await gitOk(record.directory, ["commit", "-qm", `docs(plans): record ${plan.slug}`])
  return { root, directory: record.directory, planDir, record }
}

test(
  "the record of an item with several sub-items passes every real validator",
  async () => {
    const input = {
      item: ITEM,
      reading: reading([
        task("201"),
        task("202", { role: "architect", dependsOn: ["203"], checks: [] }),
        task("203", { touches: ["src/201.ts", "package.json", "bun.lock"] }),
      ]),
    }
    const { planDir, record, root } = await written(input)
    const validated = await validatePlan(planDir)
    expect(validated.issues).toEqual([])
    expect(await validationFailure(record)).toBe(undefined)
    const config = await loadFactoryConfig(root)
    expect(await initialPlanningIssues(validated.plan as never, config, record.directory)).toEqual(
      [],
    )
    const plan = await loadPlan(planDir)
    expect(plan.tasks.map((entry) => entry.id)).toEqual(["item-201", "item-202", "item-203"])
    expect(plan.tasks.map((entry) => entry.role)).toEqual([undefined, "architect", undefined])
    // 201 and 203 share src/201.ts, so the later waits for the earlier; 202 waits for 203 as read.
    expect(plan.tasks.map((entry) => entry.dependsOn)).toEqual([[], ["item-203"], ["item-201"]])
    expect(plan.tasks[1]?.checks?.map((check) => check.name)).toEqual(["tree-clean-task"])
    expect(plan.tasks[0]?.checks?.map((check) => check.name)).toEqual([
      "check-201",
      "tree-clean-task",
    ])
    expect(plan.checks?.map((check) => check.name)).toEqual(["tree-clean", "all-clean"])
  },
  TEST_TIMEOUT_MS,
)

test(
  "the record of an item without sub-items is one task named for the item",
  async () => {
    const item: WorkItem = { ...ITEM, parts: undefined }
    const { planDir, record } = await written({ item, reading: reading([task("ABC-12")]) })
    expect((await validatePlan(planDir)).issues).toEqual([])
    expect(await validationFailure(record)).toBe(undefined)
    const plan = await loadPlan(planDir)
    expect(plan.tasks.map((entry) => entry.id)).toEqual(["item-abc12"])
  },
  TEST_TIMEOUT_MS,
)

test(
  "commands and paths with quotes, colons, hashes, dollars, pipes, backslashes and leading dashes survive the frontmatter",
  async () => {
    const commands = [
      `git log --format='%h: %s' -- 'a b' "c#d" | cat`,
      'git grep -e "$HOME" -- \\\\x',
      "git diff --check # not a comment? yes: it is",
      "git show --stat -- -weird",
    ]
    const touches = ["src/a: b.ts", "src/#c.ts", "src/$d.ts", "src/e|f.ts", "-src/i.ts"]
    const checks = commands.map((command, index) => ({ name: `awkward-${index}`, command }))
    const { planDir, record } = await written({
      item: ITEM,
      reading: reading([task("201", { touches, checks }), task("202"), task("203")], {
        baseline: { name: "tree-clean", command: commands[0] ?? "" },
        checks: [],
      }),
    })
    expect((await validatePlan(planDir)).issues).toEqual([])
    expect(await validationFailure(record)).toBe(undefined)
    const plan = await loadPlan(planDir)
    expect(plan.tasks[0]?.touches).toEqual(touches)
    expect(plan.tasks[0]?.checks?.map((check) => check.command)).toEqual([...commands, commands[0]])
    expect(plan.preflightChecks?.[0]?.command).toBe(commands[0])
  },
  TEST_TIMEOUT_MS,
)

test(
  "setup commands reach the plan and every task, and a task's checks may be empty",
  async () => {
    const setup = [{ name: "install", command: "git status --short" }]
    const { planDir, record } = await written({
      item: ITEM,
      reading: reading([task("201", { checks: [] }), task("202", { checks: [] }), task("203")], {
        setup,
        checks: [],
      }),
    })
    expect((await validatePlan(planDir)).issues).toEqual([])
    expect(await validationFailure(record)).toBe(undefined)
    const plan = await loadPlan(planDir)
    expect(plan.setupChecks?.map((check) => check.name)).toEqual(["install"])
    expect(plan.tasks.every((entry) => entry.setupChecks?.[0]?.name === "install")).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "the record of an item with a sub-item left out holds the worked tasks only, and the plan names the one left out with its reason",
  async () => {
    const left = [{ key: "202", reason: "superseded by 203" }]
    const input = {
      item: ITEM,
      reading: reading([task("201"), task("203", { role: "architect", checks: [] })], { left }),
    }
    const { planDir, record } = await written(input)
    const validated = await validatePlan(planDir)
    expect(validated.issues).toEqual([])
    expect(await validationFailure(record)).toBe(undefined)
    const plan = await loadPlan(planDir)
    expect(plan.tasks.map((entry) => entry.id)).toEqual(["item-201", "item-203"])
    expect(plan.executionChecks?.flatMap((check) => check.tasks)).not.toContain("item-202")
    const files = itemRecordFiles(input)
    expect(files.map((file) => file.path)).toEqual([
      "PLAN.md",
      "ARCHITECTURE.md",
      "STATUS.md",
      "tasks/0100-item-201.md",
      "tasks/0101-item-203.md",
    ])
    for (const file of files.filter((entry) => entry.path !== "PLAN.md")) {
      expect(file.content).not.toContain("item-202")
    }
    const planText = files.find((file) => file.path === "PLAN.md")?.content ?? ""
    expect(planText).toContain("is not part of this plan")
    expect(planText).toContain('"leftOut":[{"key":"202","title":"Sub-item 202 | with a pipe"')
    expect(planText).toContain("superseded by 203")
    expect(files.find((file) => file.path === "STATUS.md")?.content).toContain("0/2")
  },
  TEST_TIMEOUT_MS,
)

test("a plan with nothing left out says nothing of a left-out sub-item", () => {
  const planText =
    itemRecordFiles({
      item: ITEM,
      reading: reading([task("201"), task("202"), task("203")]),
    }).find((file) => file.path === "PLAN.md")?.content ?? ""
  expect(planText).not.toContain("leftOut")
  expect(planText).not.toContain("is not part of this plan")
})

test("a dependency cycle between tasks refuses the record, naming the keys", () => {
  const item: WorkItem = {
    ...ITEM,
    parts: [part("201", { blockedBy: ["202"] }), part("202", { blockedBy: ["201"] })],
  }
  expect(() =>
    itemRecordFiles({
      item,
      reading: reading([task("201"), task("202", { touches: ["src/x.ts"] })]),
    }),
  ).toThrow("201 -> 202 -> 201")
})

test("keys that cannot be written into a record are refused", () => {
  expect(() => itemSlug("a b")).toThrow("cannot be written")
  expect(() => itemSlug("---")).toThrow("cannot be written")
  expect(itemSlug("ABC-12")).toBe("item-abc12")
  expect(itemSlug("335")).toBe("item-335")
})

test("two keys that differ only in punctuation are refused", () => {
  const item: WorkItem = { ...ITEM, parts: [part("a-1"), part("a1")] }
  expect(() =>
    itemRecordFiles({
      item,
      reading: reading([task("a-1"), task("a1", { touches: ["src/z.ts"] })]),
    }),
  ).toThrow("differ only in punctuation")
})
