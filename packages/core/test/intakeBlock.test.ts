/** Intake's blocks and retries: a reading without a branch, an interrupted reading, a stop and a refused start. */
import { expect, test } from "bun:test"
import { intakeStep } from "../src/intake.ts"
import { RETAKEN_ON_CHANGE, TAKEN_COMMENT } from "../src/intakeComments.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import { MAX_READING_ATTEMPTS } from "../src/intakeTake.ts"
import { itemDigest } from "../src/intakeText.ts"
import { itemReaderFrame } from "../src/itemQuotation.ts"
import { MAX_ITEM_BODY_CHARACTERS } from "../src/workSource.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { rejectionOf } from "./httpServer.ts"
import { admittedIssue, intakeHarness, scriptedSource, TOKEN } from "./intakeFixture.ts"
import { registerPlanningBranchFixtures, TEST_TIMEOUT_MS } from "./planningBranchFixture.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: "acme/widgets", token: TOKEN }

test.each([
  ["declined", "it duplicates plan 0003", "it duplicates plan 0003"],
  [
    "failed",
    "a reader's reply is not exactly one JSON object",
    "the reading failed: a reader's reply is not exactly one JSON object",
  ],
] as const)(
  "a reading that %s blocks the item with its cause, posted on the item and told in the conversation",
  async (kind, cause, blocked) => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const harness = await intakeHarness(github, { script: [{ kind, cause }] })
      const step = await intakeStep(harness.inputs)
      expect(step).toMatchObject({ kind: "blocked", cause: blocked })
      expect(await harness.record(issue)).toMatchObject({
        state: "blocked",
        cause: blocked,
      })
      expect(github.comments(issue).at(-1)?.body).toBe(
        `This item could not be started: ${blocked}\n\n${RETAKEN_ON_CHANGE}`,
      )
      expect(harness.notices.at(-1)).toBe(
        `Intake: GitHub item ${issue} "Add math" is blocked: ${blocked}. ${RETAKEN_ON_CHANGE} /makina-implement ${issue} asks for it again.`,
      )
    })
  },
)

test("no name in a reader's words notifies anyone, and no reference in them links an issue, from the comment of a blocked item", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const cause = "ask @acme/everyone or [~jdoe] first, as #3 did"
    const harness = await intakeHarness(github, { script: [{ kind: "declined", cause }] })
    // The record and the conversation keep the cause as the reader wrote it: neither is a tracker.
    expect(await intakeStep(harness.inputs)).toMatchObject({ kind: "blocked", cause })
    expect(github.comments(issue).at(-1)?.body).toStartWith(
      "This item could not be started: ask @\u200Bacme/everyone or [\u200B~jdoe] first, as #\u200B3 did\n\n",
    )
  })
})

test(
  "no name in a reader's notes notifies anyone, and no reference in them links an issue, from the comment of a read item, whose branch and plan stay byte for byte",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const notes = "Ask [~jdoe] or @acme/security; GH-12 covers this, or #7?"
      const harness = await intakeHarness(github, {
        script: [
          {
            kind: "ready",
            slug: "fix-gh-12",
            reading: { notes },
            tasks: [{ notes: "Thanks @octocat" }],
          },
        ],
      })
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      const posted = github.comments(issue).map((comment) => comment.body)[1] ?? ""
      // The names the host made are what a person copies: no invisible character is put in them.
      expect(posted).toContain("It is recorded as plan fix-gh-12 on branch plans/fix-gh-12. ")
      expect(posted).not.toContain("plan fix-gh-\u200B12")
      // The readers' own words beside them notify and link nothing.
      expect(posted).toContain("- Notes: Thanks @\u200Boctocat")
      expect(posted).toContain(
        "Notes on the whole item: Ask [\u200B~jdoe] or @\u200Bacme/security; GH-\u200B12 covers this, or #\u200B7?",
      )
    })
  },
  TEST_TIMEOUT_MS,
)

test("a blocked cause posted on the item names no local path outside the repository", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const harness = await intakeHarness(github)
    const cause = `checkout ${harness.root}/docs/plans/x and /home/someone/.local/state/makina/planning/k failed`
    harness.script.push({ kind: "failed", cause })
    await intakeStep(harness.inputs)
    const posted = github.comments(issue).at(-1)?.body ?? ""
    expect(posted).toContain("the reading failed: checkout docs/plans/x and <local path> failed")
    expect(posted).not.toContain(harness.root)
  })
})

test(
  "a blocked item is skipped until its title or body changes, then taken again",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const harness = await intakeHarness(github, {
        script: [
          { kind: "declined", cause: "too vague" },
          { kind: "ready", slug: "math-tools" },
        ],
      })
      expect((await intakeStep(harness.inputs)).kind).toBe("blocked")
      expect(await intakeStep(harness.inputs)).toEqual({ kind: "idle" })
      expect(harness.reader.requests).toHaveLength(1)
      github.issue(issue).body = "Add integer addition to src/math.ts."
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      expect(await harness.record(issue)).toMatchObject({
        state: "approved",
        attempts: 1,
      })
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "an interrupted reading is read again up to the cap, then blocked",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math", "Add it.")
      const harness = await intakeHarness(github, {
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      const interrupted = {
        ...harness.inputs.source.target,
        key: String(issue),
        url: `${github.url}/acme/widgets/issues/${issue}`,
        title: "Add math",
        digest: itemDigest({ title: "Add math", body: "Add it." }),
        state: "planning" as const,
        attempts: 1,
      }
      await saveIntakeRecord(harness.root, interrupted)
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      expect(await harness.record(issue)).toMatchObject({
        attempts: 2,
      })
      expect(github.comments(issue).some((comment) => comment.body.includes("took"))).toBe(false)
      const exhausted = { ...interrupted, attempts: MAX_READING_ATTEMPTS }
      await saveIntakeRecord(harness.root, exhausted)
      expect(await intakeStep(harness.inputs)).toMatchObject({
        kind: "blocked",
        cause: `its reading was interrupted ${MAX_READING_ATTEMPTS} times without settling`,
      })
      expect(harness.reader.requests).toHaveLength(1)
    })
  },
  TEST_TIMEOUT_MS,
)

test("a stop during a reading leaves the item in its reading state and is never recorded as a block", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const controller = new AbortController()
    const harness = await intakeHarness(github, {
      signal: controller.signal,
      script: [{ kind: "stopped" }],
    })
    const step = intakeStep(harness.inputs)
    await harness.reader.started
    controller.abort(new Error("watch stopped"))
    expect(await rejectionOf(step, "a stopped step")).toEqual(new Error("watch stopped"))
    expect(await harness.record(issue)).toMatchObject({
      state: "planning",
      attempts: 1,
    })
    expect(github.comments(issue).map((comment) => comment.body)).toEqual([TAKEN_COMMENT])
  })
})

test("a reading the reader refused to start gives its attempt back", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const harness = await intakeHarness(github, { script: [{ kind: "refused" }] })
    expect(await rejectionOf(intakeStep(harness.inputs), "a refused start")).toEqual(
      new Error("refused: a reading is already active in this conversation"),
    )
    expect(await harness.record(issue)).toMatchObject({
      state: "planning",
      attempts: 0,
    })
  })
})

test("an interrupted reading of an item the tracker no longer admits is blocked", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const harness = await intakeHarness(github)
    await saveIntakeRecord(harness.root, {
      ...harness.inputs.source.target,
      key: String(issue),
      url: `${github.url}/acme/widgets/issues/${issue}`,
      title: "Add math",
      digest: itemDigest({ title: "Add math", body: "Add it." }),
      state: "planning",
      attempts: 1,
    })
    github.closeIssue(issue)
    expect(await intakeStep(harness.inputs)).toMatchObject({
      kind: "blocked",
      cause:
        'its reading was interrupted and it is no longer among the open GitHub issues of acme/widgets labelled "makina"',
    })
    expect(harness.reader.requests).toEqual([])
  })
})

test("an item whose record spent a reading attempt is not told it is taken again, though the tracker is marked started", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const item = { key: "1", title: "Add math", body: "Add it.", url: "https://x.test/1" }
    const source = scriptedSource([item])
    const harness = await intakeHarness(github, {
      source,
      script: [{ kind: "ready", slug: "math-tools" }],
    })
    // A record saved before comments were noted: it holds the ids of what was posted, and no digest.
    await saveIntakeRecord(harness.root, {
      ...harness.inputs.source.target,
      key: "1",
      url: item.url,
      title: item.title,
      digest: itemDigest({ title: item.title, body: "Added before." }),
      state: "blocked",
      attempts: 1,
      cause: "too vague",
      posted: ["c0"],
    })
    expect((await intakeStep({ ...harness.inputs, only: "1" })).kind).toBe("planned")
    expect(source.posted.map((posted) => posted.text)).not.toContain(TAKEN_COMMENT)
    expect(source.marks).toContain("1 started")
  })
})

test("a blocked item retries for edits in omitted issue and open sub-issue text without changing reader excerpts", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const side = "x".repeat(MAX_ITEM_BODY_CHARACTERS)
    const parent = admittedIssue(github, "Parent", `${side}a${side}`)
    const child = github.addIssue({ title: "Child", parent, body: `${side}b${side}` })
    const declined = { kind: "declined", cause: "Unclear" } as const
    const { inputs, reader } = await intakeHarness(github, {
      script: [declined, declined, declined],
    })
    expect((await intakeStep(inputs)).kind).toBe("blocked")
    expect((await intakeStep(inputs)).kind).toBe("idle")
    github.issue(parent).body = `${side}c${side}`
    expect((await intakeStep(inputs)).kind).toBe("blocked")
    expect((await intakeStep(inputs)).kind).toBe("idle")
    github.issue(child).body = `${side}d${side}`
    expect((await intakeStep(inputs)).kind).toBe("blocked")
    expect((await intakeStep(inputs)).kind).toBe("idle")
    const frames = reader.requests.map(({ item }) => itemReaderFrame(item).join("\n"))
    const firstReadAndTwoRetries = 3
    expect(frames).toHaveLength(firstReadAndTwoRetries)
    expect(new Set(frames).size).toBe(1)
  })
})

test("a block saved with only an excerpt is retried once to record the whole description", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const title = "Long"
    const key = admittedIssue(github, title, "x".repeat(MAX_ITEM_BODY_CHARACTERS + 1))
    const { root, inputs, record } = await intakeHarness(github, {
      script: [{ kind: "declined", cause: "Unclear" }],
    })
    const [item] = await inputs.source.items()
    await saveIntakeRecord(root, {
      ...inputs.source.target,
      key: String(key),
      title,
      url: item.url,
      digest: itemDigest({ title, body: item.body }),
      state: "blocked",
      attempts: 1,
      cause: "Unclear",
    })
    expect((await intakeStep(inputs)).kind).toBe("blocked")
    expect((await record(key))?.digest).toBe(itemDigest(item))
    expect((await intakeStep(inputs)).kind).toBe("idle")
  })
})
