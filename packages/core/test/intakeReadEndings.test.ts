/**
 * What each ending of intake's reading of an item does: a whole read the tracker refused, an item too
 * large to quote once its comments are in, a stop, and a comment the tracker gave no id for.
 */
import { expect, spyOn, test } from "bun:test"
import { intakeStep } from "../src/intake.ts"
import { MAX_ITEM_QUOTATION_BYTES } from "../src/intakeText.ts"
import type { WorkItem, WorkItemPart } from "../src/workSource.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { rejectionOf } from "./httpServer.ts"
import { intakeHarness, REPOSITORY, scriptedSource, TOKEN } from "./intakeFixture.ts"
import { registerPlanningBranchFixtures } from "./planningBranchFixture.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: REPOSITORY, token: TOKEN }
/** The comments of a sub-item, each as long as a source bounds one. */
const COMMENT_CHARACTERS = 4000
const LONG_COMMENT = "c".repeat(COMMENT_CHARACTERS)
/** The newest comments one item or sub-item is quoted with. */
const QUOTED_COMMENTS = 30
/** The characters of "This item is taken." */
const TAKEN_PREFIX = 19
/** The index past the comments of the readers' findings among those posted. */
const _FINDINGS_END = 4

/** An open sub-item of the item `1`. */
function part(key: string, over: Partial<WorkItemPart> = {}): WorkItemPart {
  return {
    key,
    title: `Part ${key}`,
    body: `Do ${key}.`,
    url: `https://x.test/${key}`,
    open: true,
    ...over,
  }
}

/** The item `1` with the given sub-items. */
function itemWith(...parts: WorkItemPart[]): WorkItem {
  const item = { key: "1", title: "Add math", body: "Add it.", url: "https://x.test/1" }
  if (parts.length === 0) {
    return item
  }
  return { ...item, parts }
}

test("a whole read the tracker refused gives its attempt back, blocks nothing and is tried again by a later step", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const tracker = { refusing: true as boolean }
    const source = scriptedSource([itemWith(part("2"))], (item) => {
      if (tracker.refusing) {
        return Promise.reject(new Error("GitHub refused GET the comments with 502"))
      }
      return item
    })
    const harness = await intakeHarness(github, {
      source,
      script: [{ kind: "ready", slug: "math-tools" }],
    })
    const failure = await rejectionOf(intakeStep(harness.inputs), "a refused read")
    expect(failure).toEqual(new Error("GitHub refused GET the comments with 502"))
    expect(await harness.record("1")).toMatchObject({
      state: "planning",
      attempts: 0,
    })
    expect(harness.reader.requests).toEqual([])
    expect(source.posted.map((posted) => posted.text.slice(0, TAKEN_PREFIX))).toEqual([
      "This item is taken.",
    ])
    tracker.refusing = false
    expect((await intakeStep(harness.inputs)).kind).toBe("planned")
    // The claim was told once: the retry of an interrupted item posts nothing a second time.
    expect(
      source.posted.filter((posted) => posted.text.startsWith("This item is taken")),
    ).toHaveLength(1)
  })
})

test("an item that cannot be quoted whole once its comments are in is blocked, its attempt given back and no reader started", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const comments = Array.from({ length: QUOTED_COMMENTS }, () => LONG_COMMENT)
    const parts = [part("2"), part("3"), part("4")]
    const listed = itemWith(...parts)
    const source = scriptedSource([listed], (item) => ({
      ...item,
      parts: parts.map((open) => ({ ...open, comments })),
    }))
    const harness = await intakeHarness(github, { source })
    const step = await intakeStep(harness.inputs)
    expect(step).toMatchObject({
      kind: "blocked",
      cause: expect.stringMatching(
        new RegExp(
          `^it and its sub-items are \\d+ bytes of text, more than the ${MAX_ITEM_QUOTATION_BYTES} one reading is given; split it into several items$`,
          "u",
        ),
      ),
    })
    expect(harness.reader.requests).toEqual([])
    expect(await harness.record("1")).toMatchObject({
      state: "blocked",
      attempts: 0,
    })
    expect(source.posted.at(-1)?.text).toStartWith(
      "This item could not be started: it and its sub-items are ",
    )
  })
})

test("a reading that stopped leaves nothing posted but the claim and no record of a block", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const controller = new AbortController()
    const source = scriptedSource([itemWith(part("2"))])
    const harness = await intakeHarness(github, {
      source,
      signal: controller.signal,
      script: [{ kind: "stopped" }],
    })
    const step = intakeStep(harness.inputs)
    await harness.reader.started
    controller.abort(new Error("watch stopped"))
    expect(await rejectionOf(step, "a stopped reading")).toEqual(new Error("watch stopped"))
    expect(source.posted).toHaveLength(1)
    expect(await harness.record("1")).toMatchObject({
      state: "planning",
      attempts: 1,
      posted: ["c1"],
    })
  })
})

test.each(["failed", "declined"] as const)(
  "a stop while removing the reader card leaves a %s reading in planning",
  async (kind) => {
    await withFakeGithub(GITHUB, async (github) => {
      const controller = new AbortController()
      const reason = new Error("watch stopped during card removal")
      const source = scriptedSource([itemWith()])
      const harness = await intakeHarness(github, {
        source,
        signal: controller.signal,
        script: [{ kind, cause: "no work" }],
      })
      const cards = await import("../src/workCards.ts")
      const remove = cards.removeWorkCard
      const removal = spyOn(cards, "removeWorkCard").mockImplementationOnce(async (root, id) => {
        await remove(root, id)
        controller.abort(reason)
      })
      try {
        await expect(intakeStep(harness.inputs)).rejects.toBe(reason)
        expect(source.posted).toHaveLength(1)
        expect(await harness.record("1")).toMatchObject({ state: "planning", posted: ["c1"] })
      } finally {
        removal.mockRestore()
      }
    })
  },
)

/** The comments a read item is told once: that it was taken, and what the reading found. */
const NOTED_COMMENTS = 2

test("a comment the tracker gave no id for is posted and recorded as nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const source = scriptedSource([itemWith()])
    const quiet = { ...source, comment: () => Promise.resolve(undefined) }
    const harness = await intakeHarness(github, {
      source: quiet,
      approve: "manual",
      script: [{ kind: "ready", slug: "math-tools" }],
    })
    await intakeStep(harness.inputs)
    const record = await harness.record("1")
    expect(record?.posted).toBeUndefined()
    // The comment that the item was taken and the one that it was read, each noted before it is posted.
    expect(record?.noted).toHaveLength(NOTED_COMMENTS)
  })
})
