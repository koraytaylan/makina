/** A tracker item read end to end through the planning host: readers, the host-written record, and every ending. */
import { expect, test } from "bun:test"
import { pathPresent } from "@makina/core/fsPath.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import { approvePlanningBranch } from "@makina/core/planningApproval.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import {
  ITEM_TITLE,
  itemWithParts,
  partReply,
  read,
  readerFor,
  registerReadingHooks,
  TASK_TITLE_PREFIX,
  TEST_TIMEOUT_MS,
} from "./itemReadingFixture.ts"

registerReadingHooks()

/** The saved record of a ready reading, its checkout's state and the files its branch holds. */
async function recordOf(root: string, branch: string) {
  const [record] = await listPlanningRecords(root)
  const directory = record?.directory ?? root
  return {
    record,
    head: await revParse(directory, "HEAD"),
    clean: await statusClean(directory),
    files: (await gitOk(root, ["ls-tree", "-r", "--name-only", branch, "docs/plans"]))
      .trim()
      .split("\n"),
  }
}

test(
  "a ready reading leaves one validated branch holding the item's plan, and nothing else was planned",
  async () => {
    const { root, api, planner } = await readerFor()
    api.partReplies.set("201", [
      partReply("src/shared.ts", { checks: [{ name: "probe-201", command: "git diff --check" }] }),
    ])
    api.partReplies.set("202", [
      partReply("src/other.ts", { dependsOn: ["203"], role: "architect" }),
    ])
    api.partReplies.set("203", [partReply("src/shared.ts")])
    const run = read(planner, itemWithParts())
    const outcome = await run.settled
    expect(outcome.kind).toBe("ready")
    if (outcome.kind !== "ready") {
      throw new Error(outcome.cause)
    }
    expect(run.phases).toEqual([
      { phase: "reading-item" },
      { phase: "reading-parts", parts: 3 },
      { phase: "recording" },
      { phase: "ready", branch: outcome.branch },
    ])
    expect(outcome.branch).toBe("plans/item-abc12")
    expect(
      outcome.reading.tasks.map(({ key, role, dependsOn }) => ({ key, role, dependsOn })),
    ).toEqual([
      { key: "201", role: "developer", dependsOn: [] },
      // 202 waits for 201 as the tracker says and for 203 as its reader found.
      { key: "202", role: "architect", dependsOn: ["201", "203"] },
      // 203 shares src/shared.ts with 201, so the host orders it after 201.
      { key: "203", role: "developer", dependsOn: ["201"] },
    ])
    const saved = await recordOf(root, outcome.branch)
    expect(saved.record?.branch).toBe("plans/item-abc12")
    expect(saved.record?.readyOid).toBe(saved.head)
    expect(saved.record?.approvedOid).toBeUndefined()
    expect(saved.record?.plans.map((plan) => plan.slug)).toEqual([outcome.plan])
    expect(saved.clean).toBe(true)
    expect(saved.files).toEqual(
      [
        "ARCHITECTURE.md",
        "PLAN.md",
        "STATUS.md",
        "tasks/0100-item-201.md",
        "tasks/0101-item-202.md",
        "tasks/0102-item-203.md",
      ].map((file) => `docs/plans/${outcome.plan}/${file}`),
    )
  },
  TEST_TIMEOUT_MS,
)

test(
  "only readers run, and the item is quoted to them as data naming no tracker",
  async () => {
    const { api, planner } = await readerFor()
    api.partReplies.set("201", [partReply("src/a.ts")])
    const outcome = await read(planner, itemWithParts()).settled
    expect(outcome.kind).toBe("ready")
    // Only readers ran: no plan author, packet author or review.
    expect(new Set(api.readerTitles)).toEqual(
      new Set([
        ITEM_TITLE,
        `${TASK_TITLE_PREFIX}201`,
        `${TASK_TITLE_PREFIX}202`,
        `${TASK_TITLE_PREFIX}203`,
      ]),
    )
    expect(
      [...api.sessions.values()].every((session) => session.title.startsWith("Architect: reading")),
    ).toBe(true)
    // A reader's prompt quotes the item as data and names no tracker or URL.
    const itemPrompt = api.prompts.find((text) => text.includes("quoted below as one JSON object"))
    expect(itemPrompt).toContain("BEGIN ITEM ")
    expect(api.prompts.join("\n")).not.toContain("tracker.example")
  },
  TEST_TIMEOUT_MS,
)

test(
  "the branch of a ready reading is approved by the unchanged approval path",
  async () => {
    const { root, planner } = await readerFor()
    const outcome = await read(planner, itemWithParts({ parts: undefined })).settled
    if (outcome.kind !== "ready") {
      throw new Error(JSON.stringify(outcome))
    }
    const report = await approvePlanningBranch(root, outcome.branch)
    expect(report).toContain("squash-merged 1 plan(s)")
    expect(await pathPresent(`${root}/docs/plans/${outcome.plan}/tasks/0100-item-abc12.md`)).toBe(
      true,
    )
  },
  TEST_TIMEOUT_MS,
)
