import { expect, test } from "bun:test"
import { within } from "@makina/core/test/timing.ts"
import { waitForMainModel } from "../src/mainModelWait.ts"
import type { MainSessionFacts } from "../src/roleContract.ts"

const LONG_WAIT_MS = 60_000
const POST_DELAY_MS = 30

test("a resume waits for the model the mod posts just after a load", async () => {
  let facts: MainSessionFacts = { model: undefined, effort: undefined }
  setTimeout(() => {
    facts = { model: "haiku", effort: "low" }
  }, POST_DELAY_MS)
  await within(
    waitForMainModel(() => facts, new AbortController().signal, LONG_WAIT_MS),
    "the model",
  )
  expect(facts.model).toBe("haiku")
})

test("the wait gives up at its bound, so the resume refuses in its own words", async () => {
  const facts: MainSessionFacts = { model: undefined, effort: undefined }
  await expect(
    within(
      waitForMainModel(() => facts, new AbortController().signal, 0),
      "the bound",
    ),
  ).resolves.toBeUndefined()
  expect(facts.model).toBeUndefined()
})

test("an unload ends the wait at once", async () => {
  const facts: MainSessionFacts = { model: undefined, effort: undefined }
  const abort = new AbortController()
  const waiting = waitForMainModel(() => facts, abort.signal, LONG_WAIT_MS)
  abort.abort()
  await expect(
    within(
      waiting.catch(() => undefined),
      "the unload",
    ),
  ).resolves.toBeUndefined()
})
