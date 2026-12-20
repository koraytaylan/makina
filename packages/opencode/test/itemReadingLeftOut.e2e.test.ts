/** A tracker item read end to end when some of its sub-items cannot be worked: they are left out and the rest is read and recorded. */
import { expect, test } from "bun:test"
import { gitOk } from "@makina/core/git.ts"
import { REREADS_PER_TASK } from "@makina/core/itemReadingParts.ts"
import {
  itemWithParts,
  nothingLeft,
  part,
  partReply,
  read,
  readerFor,
  registerReadingHooks,
  TASK_TITLE_PREFIX,
  TEST_TIMEOUT_MS,
} from "./itemReadingFixture.ts"

registerReadingHooks()

/** The readers of the item and of its three tasks. */
const READERS_OF_FOUR = 4
const NOTHING = { branches: "", records: 0, worktrees: 1 }
const SUPERSEDED = "superseded by another sub-item"
const CORRECTION_PREFIX = "Format correction only, not a new reading"

const rejected = (reason: string): string => JSON.stringify({ rejected: reason })

/** How many reader sessions were asked for the task `key`, corrections excluded. */
function readersOf(titles: readonly string[], key: string): number {
  return titles.filter((title) => title === `${TASK_TITLE_PREFIX}${key}`).length
}

/** One file of the ready record's branch. */
async function recordFile(
  root: string,
  record: { branch: string; plan: string },
  file: string,
): Promise<string> {
  return await gitOk(root, ["show", `${record.branch}:docs/plans/${record.plan}/${file}`])
}

test(
  "a rejected task is left out, the others are read to the end, and the record names it only under leftOut",
  async () => {
    const { root, api, planner } = await readerFor()
    api.partReplies.set("202", [rejected(SUPERSEDED)])
    const outcome = await read(planner, itemWithParts()).settled
    if (outcome.kind !== "ready") {
      throw new Error(JSON.stringify(outcome))
    }
    expect(outcome.reading.tasks.map((task) => task.key)).toEqual(["201", "203"])
    expect(outcome.reading.left).toEqual([{ key: "202", reason: SUPERSEDED }])
    for (const task of outcome.reading.tasks) {
      expect(task.dependsOn).not.toContain("202")
    }
    // Nobody waited for 202, so no reader was asked twice and none was interrupted.
    expect(api.readerTitles).toHaveLength(READERS_OF_FOUR)
    const files = (
      await gitOk(root, ["ls-tree", "-r", "--name-only", outcome.branch, "docs/plans"])
    )
      .trim()
      .split("\n")
    expect(files.filter((file) => file.includes("/tasks/"))).toEqual([
      `docs/plans/${outcome.plan}/tasks/0100-item-201.md`,
      `docs/plans/${outcome.plan}/tasks/0101-item-203.md`,
    ])
    const plan = await recordFile(root, outcome, "PLAN.md")
    expect(plan).toContain('"leftOut":[{"key":"202","title":"Sub-item 202"')
    expect(plan).toContain(SUPERSEDED)
    expect(plan).toContain("is not part of this plan")
    const architecture = await recordFile(root, outcome, "ARCHITECTURE.md")
    expect(architecture).not.toContain("item-202")
    expect(plan).not.toContain("item-202")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a task that the tracker says waits for a left-out task is read again, told why, and is worked",
  async () => {
    const { api, planner } = await readerFor()
    api.partReplies.set("201", [rejected(SUPERSEDED)])
    api.partReplies.set("202", [partReply("src/a.ts"), partReply("src/b.ts")])
    const outcome = await read(planner, itemWithParts()).settled
    if (outcome.kind !== "ready") {
      throw new Error(JSON.stringify(outcome))
    }
    expect(readersOf(api.readerTitles, "202")).toBe(2)
    expect(readersOf(api.readerTitles, "203")).toBe(1)
    expect(outcome.reading.left.map((left) => left.key)).toEqual(["201"])
    expect(
      outcome.reading.tasks.map(({ key, touches, dependsOn }) => ({ key, touches, dependsOn })),
    ).toEqual([
      { key: "202", touches: ["src/b.ts"], dependsOn: [] },
      { key: "203", touches: ["src/203.ts"], dependsOn: [] },
    ])
    const again = api.prompts.filter((text) => text.includes("BEGIN LEFT-OUT "))
    expect(again).toHaveLength(1)
    expect(again[0]).toContain(SUPERSEDED)
    expect(again[0]).toContain("left out of the work")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a re-read task that needs what the left-out task would have built is left out too, and what waits for it is read again",
  async () => {
    const { api, planner } = await readerFor()
    api.partReplies.set("201", [rejected(SUPERSEDED)])
    api.partReplies.set("202", [partReply("src/a.ts"), rejected("it needs the work of 201")])
    api.partReplies.set("203", [
      partReply("src/c.ts", { dependsOn: ["202"] }),
      partReply("src/c.ts"),
    ])
    const outcome = await read(planner, itemWithParts()).settled
    if (outcome.kind !== "ready") {
      throw new Error(JSON.stringify(outcome))
    }
    expect(outcome.reading.left).toEqual([
      { key: "201", reason: SUPERSEDED },
      { key: "202", reason: "it needs the work of 201" },
    ])
    expect(outcome.reading.tasks.map((task) => task.key)).toEqual(["203"])
    expect(outcome.reading.tasks[0]?.dependsOn).toEqual([])
    expect(readersOf(api.readerTitles, "202")).toBe(2)
    expect(readersOf(api.readerTitles, "203")).toBe(2)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a task whose own reader named a left-out task is read again and may not name it again",
  async () => {
    const { api, planner } = await readerFor()
    api.partReplies.set("202", [rejected(SUPERSEDED)])
    api.partReplies.set("203", [
      partReply("src/c.ts", { dependsOn: ["202"] }),
      partReply("src/c.ts", { dependsOn: ["202"] }),
      partReply("src/c.ts", { dependsOn: ["201"] }),
    ])
    const outcome = await read(planner, itemWithParts()).settled
    if (outcome.kind !== "ready") {
      throw new Error(JSON.stringify(outcome))
    }
    expect(readersOf(api.readerTitles, "203")).toBe(2)
    // The re-read named the left-out task, was corrected once, and then named a worked task.
    expect(api.prompts.filter((text) => text.startsWith(CORRECTION_PREFIX))).toHaveLength(1)
    expect(outcome.reading.tasks.find((task) => task.key === "203")?.dependsOn).toEqual(["201"])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a dense cascade rereads each dependent once with all the reasons, even after a round leaves nothing out",
  async () => {
    const { api, planner } = await readerFor()
    const keys = ["201", "202", "203", "204", "205"]
    const parts = keys.map((key, index) => part(key, { blockedBy: keys.slice(0, index) }))
    api.partReplies.set("201", [rejected(SUPERSEDED)])
    for (const key of ["202", "203"]) {
      api.partReplies.set(key, [partReply(`src/${key}.ts`), rejected(`cannot build ${key}`)])
    }
    const outcome = await read(planner, itemWithParts({ parts })).settled
    if (outcome.kind !== "ready") {
      throw new Error(JSON.stringify(outcome))
    }
    expect(outcome.reading.tasks.map(({ key }) => key)).toEqual(["204", "205"])
    for (const key of keys.slice(1)) {
      expect(readersOf(api.readerTitles, key)).toBe(2)
    }
    const last = api.prompts.at(-1)
    expect(last).toContain(SUPERSEDED)
    expect(last).toContain("cannot build 202")
    expect(last).toContain("cannot build 203")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a fresh reader that discovers another rejected dependency gets a further fresh reading",
  async () => {
    const { api, planner } = await readerFor()
    api.partReplies.set("201", [rejected(SUPERSEDED)])
    api.partReplies.set("202", [partReply("src/a.ts"), rejected("needs 201")])
    api.partReplies.set("203", [
      partReply("src/b.ts", { dependsOn: ["201"] }),
      partReply("src/c.ts", { dependsOn: ["202"] }),
      partReply("src/d.ts"),
    ])
    const outcome = await read(planner, itemWithParts()).settled
    if (outcome.kind !== "ready") {
      throw new Error(JSON.stringify(outcome))
    }
    expect(outcome.reading.tasks.map(({ touches }) => touches)).toEqual([["src/d.ts"]])
    expect(api.prompts.at(-1)).toContain(SUPERSEDED)
    expect(api.prompts.at(-1)).toContain("needs 201")
  },
  TEST_TIMEOUT_MS,
)

test.each([
  { tasks: 6, batches: 3, used: 12, next: 2 },
  { tasks: 7, batches: 2, used: 11, next: 4 },
])(
  "cyclic reader dependencies on $tasks tasks fail before starting a batch that exceeds the remaining budget",
  async ({ tasks, batches, used, next }) => {
    const logs: string[] = []
    const { root, api, planner } = await readerFor((message) => logs.push(message))
    const keys = Array.from({ length: tasks }, (_, index) => String(index + 1))
    const limit = keys.length * REREADS_PER_TASK
    const parts = keys.map((key) => part(key))
    for (const [index, key] of keys.entries()) {
      const file = `src/${key}.ts`
      const dependsOn = keys.filter((other) => other !== key)
      const replies = Array.from({ length: index }, (_, round) => {
        if (round === 0) {
          return partReply(file, { dependsOn })
        }
        return partReply(file)
      })
      api.partReplies.set(key, [...replies, rejected(SUPERSEDED)])
    }
    const outcome = await read(planner, itemWithParts({ parts })).settled
    expect(outcome).toEqual({
      kind: "failed",
      cause: `GitHub item ABC-12 has used ${used} of ${limit} task rereads. The next round needs ${next} more. Simplify the dependencies or split the item before trying again`,
    })
    const reported = logs.filter((message) => message.includes("rereading"))
    expect(reported).toHaveLength(batches)
    expect(reported.at(-1)).toBe(
      `GitHub item ABC-12: rereading ${next + 1} tasks (${used} of ${limit} task rereads)`,
    )
    for (const key of keys.slice(-next)) {
      expect(readersOf(api.readerTitles, key)).toBe(1 + batches)
    }
    expect(await nothingLeft(root)).toEqual(NOTHING)
  },
  TEST_TIMEOUT_MS,
)

test(
  "every sub-item rejected declines the item, naming how many and leaving each with its reason",
  async () => {
    const { root, api, planner } = await readerFor()
    api.partReplies.set("201", [rejected("first reason")])
    api.partReplies.set("202", [rejected("second reason")])
    api.partReplies.set("203", [rejected("third reason")])
    const outcome = await read(planner, itemWithParts()).settled
    expect(outcome).toEqual({
      kind: "declined",
      cause: "none of its 3 open sub-items can be worked",
      left: [
        { key: "201", reason: "first reason" },
        { key: "202", reason: "second reason" },
        { key: "203", reason: "third reason" },
      ],
    })
    expect(await nothingLeft(root)).toEqual(NOTHING)
  },
  TEST_TIMEOUT_MS,
)

test(
  "an item that is its own one task and is rejected by its reader declines as before, with no left-out list",
  async () => {
    const { root, api, planner } = await readerFor()
    api.partReplies.set("ABC-12", [rejected("no such module")])
    const outcome = await read(planner, itemWithParts({ parts: undefined })).settled
    expect(outcome).toEqual({
      kind: "declined",
      cause: "the reader of task ABC-12 found it cannot be worked: no such module",
    })
    expect(await nothingLeft(root)).toEqual(NOTHING)
  },
  TEST_TIMEOUT_MS,
)
