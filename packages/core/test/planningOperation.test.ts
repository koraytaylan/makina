/** A planning on screen: what each step says, whose turn it is, its role rows and what stays of its end. */
import { expect, test } from "bun:test"
import { loadNowView } from "../src/nowViewLoad.ts"
import type { NowView } from "../src/nowViewTypes.ts"
import { openPlanningView, type PlanningStep } from "../src/planningOperation.ts"
import { findSequentially } from "../src/sequential.ts"
import { readWorkCards } from "../src/workCards.ts"
import { fixture, registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { pollUntil } from "./timing.ts"

registerPlanningBranchFixtures()

const POLLS = { attempts: 500, intervalMs: 10 }
const OBJECTIVE = "Build math"
/** Words enough to make a goal longer than a retry repeats. */
const LONG_GOAL_WORDS = 2000

/** What the one block of `root` says, once it says `sentence` or the wait ran out. */
async function saying(root: string, sentence: string): Promise<string | undefined> {
  let view: NowView = await loadNowView(root, { work: undefined })
  await pollUntil(async () => {
    view = await loadNowView(root, { work: undefined })
    return view.blocks[0]?.sentence === sentence
  }, POLLS)
  return view.blocks[0]?.sentence
}

test("each step says what runs now, or whose turn it is", async () => {
  const root = await fixture()
  const view = await openPlanningView(root, OBJECTIVE, { kind: "loading" }, () => undefined)
  const steps: [PlanningStep, string][] = [
    [
      { kind: "integrating", round: 1, rounds: 2 },
      "Reviewing how the plans fit together: round 1 of 2.",
    ],
    [
      { kind: "correcting", slug: "0001-a", round: 2, rounds: 3 },
      "Correcting 0001-a: round 2 of 3.",
    ],
    [{ kind: "authoring" }, "The architects write the plans."],
    [{ kind: "authoring", plans: 3 }, "The architects write 3 plans."],
    [{ kind: "revising" }, "The architect revises the plans for your decisions."],
    [
      { kind: "preparing" },
      "This chat starts the discovery next. If the chat asked a question, answer it there.",
    ],
  ]
  const said: (string | undefined)[] = []
  await findSequentially(steps, async ([step, sentence]) => {
    view.step(step)
    said.push(await saying(root, sentence))
  })
  expect(said).toEqual(steps.map(([, sentence]) => sentence))
  await view.end()
  expect((await loadNowView(root, { work: undefined })).blocks).toEqual([])
})

test("a role has a row from its wait to its end, with why it failed", async () => {
  const root = await fixture()
  const view = await openPlanningView(root, OBJECTIVE, { kind: "loading" }, () => undefined)
  const first = view.role("Discovery")
  first.running("p/a")
  first.ended()
  view.role("Author").ended("the model\nwas lost")
  await pollUntil(
    async () => (await readWorkCards(root)).cards[0]?.operation?.agents?.length === 2,
    POLLS,
  )
  const [card] = (await readWorkCards(root)).cards
  expect(card?.model).toBe("p/a")
  expect(card?.operation?.agents?.map((agent) => [agent.role, agent.state, agent.note])).toEqual([
    ["Discovery", "done", undefined],
    ["Author", "failed", "the model was lost"],
  ])
  await view.end()
})

test("a goal too long to repeat keeps its outcome and offers no second start", async () => {
  const root = await fixture()
  const view = await openPlanningView(
    root,
    "goal ".repeat(LONG_GOAL_WORDS),
    { kind: "loading" },
    () => undefined,
  )
  await view.end({ kind: "failed", cause: "no model" })
  const [card] = (await readWorkCards(root)).cards
  expect(card?.operation).toMatchObject({ state: "failed", cause: "no model" })
  expect(card?.operation?.retry).toBeUndefined()
})
