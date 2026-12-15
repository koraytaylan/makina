/**
 * Intake's reading of an item: the item read whole by its source, what the readers found posted as
 * one comment on each sub-item and one on the item, and the ids of every comment kept for the next
 * reading.
 */
import { expect, test } from "bun:test"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { intakeStep } from "../src/intake.ts"
import { itemFields } from "../src/intakeContext.ts"
import { readIntakeRecord, saveIntakeRecord } from "../src/intakeRecord.ts"
import { sha256Hex } from "../src/sha256.ts"
import type { WorkItem, WorkItemPart } from "../src/workSource.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { intakeHarness, REPOSITORY, scriptedSource, TOKEN } from "./intakeFixture.ts"
import { registerPlanningBranchFixtures, TEST_TIMEOUT_MS } from "./planningBranchFixture.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: REPOSITORY, token: TOKEN }
/** The comments of a sub-item, each as long as a source bounds one. */
const COMMENT_CHARACTERS = 4000
const _LONG_COMMENT = "c".repeat(COMMENT_CHARACTERS)
/** The newest comments one item or sub-item is quoted with. */
const _QUOTED_COMMENTS = 30
/** The characters of "This item is taken." */
const _TAKEN_PREFIX = 19
/** The index past the comments of the readers' findings among those posted. */
const FINDINGS_END = 4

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

test(
  "a read item gets one comment on each sub-item and one on itself, and every id the tracker answered is kept in its record",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const source = scriptedSource([itemWith(part("2"), part("3"))])
      const harness = await intakeHarness(github, {
        source,
        script: [
          {
            kind: "ready",
            slug: "math-tools",
            tasks: [{ touches: ["src/two.ts"] }, { touches: ["src/three.ts"], dependsOn: ["2"] }],
          },
        ],
      })
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      expect(source.posted.map((posted) => posted.key)).toEqual(["1", "2", "3", "1", "1"])
      expect(source.posted[1]?.text).toContain("- Files it changes: `src/two.ts`.")
      expect(source.posted[2]?.text).toContain("- It waits for these sub-items to land first: #2.")
      expect(source.posted[3]?.text).toContain("it has 2 open sub-items")
      const record = await readIntakeRecord(harness.root, "github", "1")
      expect(record?.posted).toEqual(source.posted.map((posted) => posted.id))
      expect(record?.noted).toEqual(
        source.posted
          .slice(0, FINDINGS_END)
          .map((posted) => sha256Hex(`${posted.key}\n${posted.text}`)),
      )
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "a reading comment already posted is not posted again, and a sub-item the reader had nothing to say about gets none",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const source = scriptedSource([itemWith(part("2"), part("3"))])
      const harness = await intakeHarness(github, {
        source,
        approve: "manual",
        script: [
          { kind: "ready", slug: "math-tools" },
          { kind: "ready", slug: "math-tools-again" },
        ],
      })
      expect((await intakeStep(harness.inputs)).kind).toBe("awaiting-approval")
      const first = source.posted.length
      // The step was interrupted before the reading was settled: the same item is read again.
      const interrupted = await readIntakeRecord(harness.root, "github", "1")
      if (interrupted === undefined) {
        throw new Error("the item was not recorded")
      }
      await saveIntakeRecord(harness.root, { ...itemFields(interrupted), state: "planning" })
      expect((await intakeStep(harness.inputs)).kind).toBe("awaiting-approval")
      const again = source.posted.slice(first)
      // The sub-items' comments are the same text, so only the item's own comment, which names the
      // new branch, is posted a second time.
      expect(again.map((posted) => posted.key)).toEqual(["1"])
      expect(again[0]?.text).toContain("plans/math-tools-again")
      expect(source.posted.filter((posted) => posted.key === "2")).toHaveLength(1)
    })
  },
  TEST_TIMEOUT_MS,
)

test("a task the reader found nothing for is told nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const source = scriptedSource([itemWith(part("2"), part("3"))])
    const harness = await intakeHarness(github, {
      source,
      approve: "manual",
      script: [
        {
          kind: "ready",
          slug: "math-tools",
          tasks: [{ touches: [], checks: [], dependsOn: [], notes: "" }, {}],
        },
      ],
    })
    await intakeStep(harness.inputs)
    expect(source.posted.map((posted) => posted.key)).toEqual(["1", "3", "1"])
  })
})

test("an item without sub-items gets one comment that holds what it needs and what the readers found of the whole", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const source = scriptedSource([itemWith()])
    const harness = await intakeHarness(github, {
      source,
      script: [{ kind: "ready", slug: "math-tools" }],
    })
    await intakeStep(harness.inputs)
    expect(source.posted.map((posted) => posted.key)).toEqual(["1", "1", "1"])
    expect(source.posted[1]?.text).toStartWith("This item was read: it is one task.\n\n")
    expect(source.posted[1]?.text).toContain("- Files it changes: `src/math.ts`.")
  })
})

test("the whole read of an item is what the reader is given, and the comments already posted are told to the source as its own", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const listed = itemWith(part("2"))
    const whole: WorkItem = {
      ...listed,
      comments: ["Use the new API."],
      parts: [part("2", { comments: ["Mind the rounding."], blockedBy: [] })],
    }
    const source = scriptedSource([listed], () => whole)
    const harness = await intakeHarness(github, {
      source,
      script: [
        { kind: "declined", cause: "too vague" },
        { kind: "failed", cause: "no reply" },
      ],
    })
    await intakeStep(harness.inputs)
    expect(harness.reader.requests[0]?.item).toBe(whole)
    expect(source.reads).toEqual([{ item: listed, own: ["c1"] }])
    // A person asks for the item again: the taken and the blocked comments are makina's own, and
    // the taken one is not posted a second time.
    await intakeStep({ ...harness.inputs, only: "1" })
    expect(source.reads.map((read) => read.own)).toEqual([["c1"], ["c1", "c2"]])
    expect((await readIntakeRecord(harness.root, "github", "1"))?.posted).toEqual([
      "c1",
      "c2",
      "c3",
    ])
  })
})

test("a source that does not read comments gives the reader the item as it was listed", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const listed = itemWith(part("2"))
    const source = scriptedSource([listed])
    const harness = await intakeHarness(github, {
      source,
      script: [{ kind: "declined", cause: "too vague" }],
    })
    await intakeStep(harness.inputs)
    expect(harness.reader.requests[0]?.item).toBe(listed)
  })
})

test("the sub-items an item is closed with are those the whole read found open", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const listed = itemWith(part("2"))
    const source = scriptedSource([listed], (item) => ({ ...item, parts: [part("2"), part("3")] }))
    const harness = await intakeHarness(github, {
      source,
      approve: "manual",
      script: [{ kind: "ready", slug: "math-tools" }],
    })
    await intakeStep(harness.inputs)
    expect((await readIntakeRecord(harness.root, "github", "1"))?.parts).toEqual(["2", "3"])
  })
})

test(
  "a malformed HttpRequestError in source.read does not refund attempts, and retake fetches shallow list plus single withParts",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const listed = itemWith(part("2"))
      const baseSource = scriptedSource([listed])
      const itemCalls: Array<boolean | undefined> = []
      const hydrated: string[] = []
      const source = {
        ...baseSource,
        items: (_signal: AbortSignal | undefined, options?: { includeParts?: boolean }) => {
          itemCalls.push(options?.includeParts)
          return Promise.resolve([
            { key: "1", title: listed.title, body: listed.body, url: listed.url },
          ])
        },
        withParts: (item: WorkItem) => {
          hydrated.push(item.key)
          return Promise.resolve(listed)
        },
        read: () => Promise.reject(new HttpRequestError("GitHub", "malformed", "bad json")),
      }
      const harness = await intakeHarness(github, { source, script: [] })
      await expect(intakeStep(harness.inputs)).rejects.toThrow("bad json")
      expect((await readIntakeRecord(harness.root, "github", "1"))?.attempts).toBe(1)
      hydrated.length = 0
      itemCalls.length = 0
      await expect(intakeStep(harness.inputs)).rejects.toThrow("bad json")
      expect(itemCalls).toEqual([false])
      expect(hydrated).toEqual(["1"])
    })
  },
  TEST_TIMEOUT_MS,
)
