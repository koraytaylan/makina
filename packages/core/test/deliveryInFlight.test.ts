import { expect, test } from "bun:test"
import { saveCheckpoint } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { inFlightRefusal } from "../src/deliveryInFlight.ts"
import { baseCheckpoint, COMMIT_OID_LENGTH } from "./checkpointFixtures.ts"
import { parsedLines } from "./configRefusal.ts"
import { scratchDirectories } from "./execution.ts"
import { deliveryLines, githubLines } from "./factoryDeliveryFixture.ts"

const scratch = scratchDirectories("makina-in-flight-")
const DELIVERING = parsedLines(...githubLines("http://127.0.0.1:9"), ...deliveryLines())
const LOCAL = parsedLines()
const REVIEWED = "0001-reviewed"
const NEXT = "0002-next"
const URL = "https://github.com/acme/widgets/pull/3"

/** Saves `slug`'s run in review, its request at {@link URL}. */
async function inReview(root: string, slug: string): Promise<void> {
  await saveCheckpoint(
    root,
    baseCheckpoint(root, {
      slug,
      phase: "review",
      delivery: {
        forge: "github",
        number: 3,
        url: URL,
        branch: `plan/${slug}`,
        head: "a".repeat(COMMIT_OID_LENGTH),
        rounds: 0,
      },
    }),
  )
}

test("with request delivery a plan is refused while another plan is in review, naming its request", async () => {
  const root = await scratch()
  await inReview(root, REVIEWED)
  expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBe(
    `refused: ${REVIEWED} is in review at ${URL}; with request delivery one plan is in flight at a time, so ${NEXT} starts after that request is merged`,
  )
})

test("with request delivery a plan is refused while another plan's run holds its live lock", async () => {
  const root = await scratch()
  const release = await acquireLock(root, REVIEWED)
  try {
    expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBe(
      `refused: ${REVIEWED} is running; with request delivery one plan is in flight at a time, so ${NEXT} starts after ${REVIEWED} is delivered and its request is merged`,
    )
  } finally {
    await release()
  }
})

test("a plan's own review, a stopped run and a repository without runs refuse nothing", async () => {
  const root = await scratch()
  expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBeUndefined()
  await inReview(root, NEXT)
  await saveCheckpoint(root, baseCheckpoint(root, { slug: REVIEWED, phase: "stopped" }))
  expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBeUndefined()
})

test("local delivery never refuses a plan as in flight", async () => {
  const root = await scratch()
  await inReview(root, REVIEWED)
  expect(await inFlightRefusal(root, NEXT, LOCAL)).toBeUndefined()
})
