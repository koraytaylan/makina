import { expect, test } from "bun:test"
import {
  plan,
  plannerFor,
  proposal,
  registerDirectPlanningHooks,
  TEST_TIMEOUT_MS,
  width,
} from "./planningDirectFixture.ts"

registerDirectPlanningHooks()

/** What a caller says its objective answers; a tracker item's framed quotation in intake. */
const REFERENCE = "The item these plans answer is quoted below.\nBEGIN ITEM 0123\n{}\nEND ITEM 0123"
/** How each role's prompt starts, by the role. */
const DISCOVERY = "You are the discovery architect"
const AUTHOR = "You are the architect OWNER"
const PACKET_AUTHOR = "You are a task-packet AUTHOR"
const REVIEWER = "You are a fresh independent read-only architect"

test(
  "a reference follows the prompt of every author and reviewer of the batch, and discovery never reads it",
  async () => {
    const { api, planner } = await plannerFor()
    api.discoveryReplies.push(proposal({ decisions: [width] }), proposal({ slug: "narrow-math" }))
    await plan(planner, { reference: REFERENCE, ask: () => Promise.resolve(["32-bit"]) }).settled
    const startingWith = (start: string) => api.prompts.filter((text) => text.startsWith(start))
    const batchRoles = [AUTHOR, PACKET_AUTHOR, REVIEWER].map(startingWith)
    expect(batchRoles.map((prompts) => prompts.length > 0)).toEqual([true, true, true])
    expect(batchRoles.flat().every((text) => text.endsWith(`\n\n${REFERENCE}`))).toBe(true)
    expect(startingWith(DISCOVERY)).toHaveLength(2)
    expect(startingWith(DISCOVERY).some((text) => text.includes(REFERENCE))).toBe(false)
    expect(api.prompts.filter((text) => text.includes(REFERENCE))).toHaveLength(
      batchRoles.flat().length,
    )
  },
  TEST_TIMEOUT_MS,
)

test(
  "a planning without a reference adds nothing to any prompt",
  async () => {
    const { api, planner } = await plannerFor()
    api.discoveryReplies.push(proposal())
    await plan(planner).settled
    const authors = api.prompts.filter((text) => text.startsWith(AUTHOR))
    expect(authors).toHaveLength(1)
    expect(authors[0]).toEndWith("Feedback for this pass: Initial authoring pass.")
  },
  TEST_TIMEOUT_MS,
)
