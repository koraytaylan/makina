/**
 * The card of a reading an intake step starts: it is on disk while the reading runs, follows the
 * reader's events, is gone when the reading ends however it ends, and no failure of it touches the
 * reading, the step or what is posted on the tracker.
 */
import { expect, test } from "bun:test"
import { intakeStep } from "../src/intake.ts"
import type { IntakeInputs } from "../src/intakeTypes.ts"
import type { ItemReadingOutcome, ItemReadingRequest } from "../src/itemReadingTypes.ts"
import {
  onWorkChange,
  readWorkCards,
  type StoredWorkCard,
  workCardDirectory,
} from "../src/workCards.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import {
  admittedIssue,
  type IntakeHarness,
  intakeHarness,
  LABEL,
  REPOSITORY,
  TOKEN,
} from "./intakeFixture.ts"
import { registerPlanningBranchFixtures, TEST_TIMEOUT_MS } from "./planningBranchFixture.ts"
import { pollUntil } from "./timing.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: REPOSITORY, token: TOKEN }
/** Polls for a card write that settles in the background. */
const CARD_POLLS = { attempts: 500, intervalMs: 10 }
const REASON = "Its own text says another sub-item replaced it."

/** The harness's inputs with a reader that first lets `before` act on its request, as the real one does. */
function observing(
  harness: IntakeHarness,
  before: (request: ItemReadingRequest) => Promise<void> | void,
): IntakeInputs {
  const { read } = harness.inputs
  return {
    ...harness.inputs,
    read: async (request): Promise<ItemReadingOutcome> => {
      await before(request)
      return await read(request)
    },
  }
}

/** The cards of the harness's repository, as a view reads them. */
async function cardsOf(harness: IntakeHarness): Promise<StoredWorkCard[]> {
  return (await readWorkCards(harness.root)).cards
}

/** An item with two open sub-issues; the second is the one a reading leaves out. */
function pair(github: Parameters<typeof admittedIssue>[0]) {
  const issue = admittedIssue(github, "Add math", "Rules for every part.")
  const first = github.addIssue({ title: "Add", body: "Do it.", labels: [LABEL], parent: issue })
  const second = github.addIssue({
    title: "Subtract",
    body: "Do it.",
    labels: [LABEL],
    parent: issue,
  })
  return { issue, first, second }
}

test(
  "a reading's card is on disk while it runs, follows its events and phases, and is gone when the step ends",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const { issue, first, second } = pair(github)
      const harness = await intakeHarness(github, {
        script: [
          {
            kind: "ready",
            slug: "math-tools",
            reading: { left: [{ key: String(second), reason: REASON }] },
          },
        ],
      })
      const seen: StoredWorkCard[][] = []
      const signals: string[] = []
      const stop = onWorkChange((root) => signals.push(root))
      const inputs = observing(harness, async (request) => {
        request.onPhase({ phase: "reading-item" })
        request.onReader?.({ kind: "item-started", model: "test/architect" })
        request.onReader?.({ kind: "item-read", tasks: 2 })
        request.onReader?.({ kind: "task-started", key: String(first) })
        request.onReader?.({ kind: "task-read", key: String(first), files: 1 })
        request.onReader?.({ kind: "task-left", key: String(second), reason: REASON })
        await pollUntil(
          async () => (await cardsOf(harness)).some((card) => card.left !== undefined),
          CARD_POLLS,
        )
        seen.push(await cardsOf(harness))
      })
      expect((await intakeStep(inputs)).kind).toBe("planned")
      stop()
      const [every] = seen
      // The intake step's own card stands beside the reading's while both run.
      expect(every?.map((card) => card.kind).sort()).toEqual(["operation", "reading"])
      const during = every?.filter((card) => card.kind === "reading")
      expect(during?.[0]).toMatchObject({
        id: `reading:${issue}`,
        kind: "reading",
        item: String(issue),
        title: "Add math",
        stage: "reading-item",
        model: "test/architect",
        stale: false,
        left: [{ key: String(second), reason: REASON }],
      })
      expect(during?.[0]?.rows.map((row) => `${row.id} ${row.state}`)).toEqual([
        "reader:item done",
        `task:${first} done`,
        `task:${second} left`,
      ])
      expect(await cardsOf(harness)).toEqual([])
      expect(signals.length).toBeGreaterThan(1)
      // What the reading decided is still all in the record: the reasons are kept beside `left`.
      expect(await harness.record(issue)).toMatchObject({
        left: [String(second)],
        leftReasons: [{ key: String(second), reason: REASON }],
      })
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "a reader whose callback throws, or a reading that fails, changes nothing of the step and leaves no card",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const harness = await intakeHarness(github, {
        script: [{ kind: "failed", cause: "the reader failed" }],
      })
      const inputs = observing(harness, (request) => {
        request.onPhase({ phase: "reading-item" })
        request.onReader?.({ kind: "task-started", key: "no-such-row" })
      })
      const step = await intakeStep(inputs)
      expect(step.kind).not.toBe("planned")
      expect(await cardsOf(harness)).toEqual([])
      expect(github.comments(issue).length).toBeGreaterThan(0)
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "a card that cannot be written is logged and the reading goes on to the same record and comments as without it",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const harness = await intakeHarness(github, {
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      // A file stands where the card directory should be: no card can be saved.
      const directory = await workCardDirectory(harness.root)
      await Bun.write(directory, "a file where the card directory should be")
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      expect(harness.logs.some((line) => line.includes("work card"))).toBe(true)
      expect(await harness.record(issue)).toMatchObject({
        state: "approved",
      })
    })
  },
  TEST_TIMEOUT_MS,
)
