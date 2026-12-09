/** A tracker item read end to end when a reader's reply is invalid, when readers name dependencies, and what the readers are told. */
import { expect, test } from "bun:test"
import { realpath } from "node:fs/promises"
import { delimiter, dirname } from "node:path"
import { gitOk, shortOid } from "@makina/core/git.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { programStub } from "@makina/core/test/programStub.ts"
import {
  ITEM_REPLY,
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

const CORRECTION_PREFIX = "Format correction only, not a new reading"

/** How many reader sessions were asked for the task `key`, corrections excluded. */
function readersOf(titles: readonly string[], key: string): number {
  return titles.filter((title) => title === `${TASK_TITLE_PREFIX}${key}`).length
}

test(
  "a reader whose reply stays invalid is replaced once by a fresh reader, whose valid reply is read",
  async () => {
    const { api, planner } = await readerFor()
    api.partReplies.set("203", ["no json", "still no json", partReply("src/c.ts")])
    const outcome = await read(planner, itemWithParts()).settled
    expect(outcome.kind).toBe("ready")
    expect(readersOf(api.readerTitles, "203")).toBe(2)
    expect(api.prompts.filter((text) => text.startsWith(CORRECTION_PREFIX))).toHaveLength(1)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a task whose readers give no usable reply is left out, and the other tasks are worked",
  async () => {
    const { api, planner } = await readerFor()
    // Four replies: the first reader's and its correction's, then the fresh reader's and its correction's.
    api.partReplies.set(
      "203",
      Array.from({ length: 4 }, () => partReply("src/c.ts", { role: "x" })),
    )
    const outcome = await read(planner, itemWithParts()).settled
    if (outcome.kind !== "ready") {
      throw new Error(JSON.stringify(outcome))
    }
    expect(outcome.reading.left).toEqual([
      {
        key: "203",
        reason: "no usable reading of it could be made: role must be one of developer, architect",
      },
    ])
    expect(outcome.reading.tasks.map(({ key }) => key)).toEqual(["201", "202"])
    expect(readersOf(api.readerTitles, "203")).toBe(2)
    expect(api.prompts.filter((text) => text.startsWith(CORRECTION_PREFIX))).toHaveLength(2)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a task that waited for a task left out for want of a usable reading is read again knowing so",
  async () => {
    const { api, planner } = await readerFor()
    api.partReplies.set(
      "201",
      Array.from({ length: 4 }, () => "no json"),
    )
    const outcome = await read(planner, itemWithParts()).settled
    if (outcome.kind !== "ready") {
      throw new Error(JSON.stringify(outcome))
    }
    expect(outcome.reading.left.map(({ key }) => key)).toEqual(["201"])
    expect(readersOf(api.readerTitles, "202")).toBe(2)
    expect(api.prompts.some((text) => text.includes("no usable reading of it could be made"))).toBe(
      true,
    )
  },
  TEST_TIMEOUT_MS,
)

test(
  "a toolchain that is no program is corrected in the item reader's own session",
  async () => {
    const { api, planner } = await readerFor()
    const named = { ...ITEM_REPLY, toolchains: ["git", "no-such-program-for-reading"] }
    api.itemReplies.push(JSON.stringify(named), JSON.stringify(ITEM_REPLY))
    const outcome = await read(planner, itemWithParts()).settled
    expect(outcome.kind).toBe("ready")
    const corrections = api.prompts.filter((text) => text.startsWith(CORRECTION_PREFIX))
    expect(corrections).toHaveLength(1)
    expect(corrections[0]).toContain(
      "toolchains names 'no-such-program-for-reading', which is no program on this machine's login PATH",
    )
    expect(api.readerTitles.filter((title) => title === ITEM_TITLE)).toHaveLength(1)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a check that runs a program installed under the home the item's toolchains leave out is corrected in the part reader's own session",
  async () => {
    const { api, planner } = await readerFor()
    const bin = await programStub("home-tool-for-reading", "exit 0")
    const home = await realpath(dirname(bin))
    const path = [bin, hostEnvironment().PATH].join(delimiter)
    api.partReplies.set("201", [
      partReply("src/a.ts", { checks: [{ name: "probe", command: "home-tool-for-reading run" }] }),
      partReply("src/a.ts"),
    ])
    const outcome = await withEnv(
      Object.fromEntries([
        ["HOME", home],
        ["PATH", path],
      ]),
      async () => await read(planner, itemWithParts()).settled,
    )
    expect(outcome.kind).toBe("ready")
    const corrections = api.prompts.filter((text) => text.startsWith(CORRECTION_PREFIX))
    expect(corrections).toHaveLength(1)
    expect(corrections[0]).toContain(
      "check 'probe' runs 'home-tool-for-reading', which is installed under the home directory and is not among the item's toolchains (git, bun)",
    )
    expect(readersOf(api.readerTitles, "201")).toBe(1)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a dependency that only a reader named and that closes a cycle is dropped",
  async () => {
    const { api, planner } = await readerFor()
    // 202 waits for 201 by the tracker; 201's reader names 202, which would close a cycle.
    api.partReplies.set("201", [partReply("src/a.ts", { dependsOn: ["202"] })])
    const outcome = await read(planner, itemWithParts()).settled
    if (outcome.kind !== "ready") {
      throw new Error(JSON.stringify(outcome))
    }
    expect(outcome.reading.tasks.map(({ key, dependsOn }) => ({ key, dependsOn }))).toEqual([
      { key: "201", dependsOn: [] },
      { key: "202", dependsOn: ["201"] },
      { key: "203", dependsOn: [] },
    ])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a touch that names a directory is corrected in the reader's own session",
  async () => {
    const { api, planner } = await readerFor()
    api.partReplies.set("201", [partReply("checks"), partReply("checks/math.ts")])
    const outcome = await read(planner, itemWithParts()).settled
    if (outcome.kind !== "ready") {
      throw new Error(JSON.stringify(outcome))
    }
    const corrections = api.prompts.filter((text) => text.startsWith(CORRECTION_PREFIX))
    expect(corrections).toHaveLength(1)
    expect(corrections[0]).toContain(
      'touches[0] "checks" is a directory in the repository; name the files in it that the task changes',
    )
    expect(readersOf(api.readerTitles, "201")).toBe(1)
    expect(outcome.reading.tasks[0]?.touches).toEqual(["checks/math.ts"])
  },
  TEST_TIMEOUT_MS,
)

test(
  "the readers are told which commit of which branch they read, and when to reject",
  async () => {
    const { root, api, planner } = await readerFor()
    expect((await read(planner, itemWithParts()).settled).kind).toBe("ready")
    const oid = shortOid((await gitOk(root, ["rev-parse", "main"])).trim())
    const item = api.prompts.find((text) => text.includes("reading one item of the project"))
    const task = api.prompts.find((text) => text.includes("reading one task of an item"))
    for (const prompt of [item, task]) {
      expect(prompt).toContain("commit")
      expect(prompt).toContain("base branch main")
      expect(prompt).toContain("never a guess about what may exist")
    }
    expect(item).toContain(`commit ${oid} `)
    expect(item).toContain("never reject the item for one of its sub-items")
    expect(task).toContain("A gap, an ambiguity or a missing detail is never a reason to reject")
    expect(task).toContain("superseded, withdrawn, obsolete or already done")
    expect(task).toContain("the later decision stands")
  },
  TEST_TIMEOUT_MS,
)
