import { expect, test } from "bun:test"
import { factoryStateSlugs, saveCheckpoint } from "../src/checkpoint.ts"
import { acquireAdmissionLock, acquireLock, acquireSelfRepairLock } from "../src/checkpointLock.ts"
import { inFlightRefusal } from "../src/deliveryInFlight.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { type FactoryStart, startFactory } from "../src/factory.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import { baseCheckpoint, COMMIT_OID_LENGTH } from "./checkpointFixtures.ts"
import { parsedLines } from "./configRefusal.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { deliveryLines, githubLines } from "./factoryDeliveryFixture.ts"

import { linkedCheckout } from "./hostConfigurationFixture.ts"

const scratch = scratchDirectories("makina-in-flight-")
const DELIVERING = parsedLines(...githubLines("http://127.0.0.1:9"), ...deliveryLines())
const LOCAL = parsedLines()
const REVIEWED = "0001-reviewed"
const NEXT = "0002-next"
const URL = "https://github.com/acme/widgets/pull/3"

async function repository(): Promise<string> {
  const root = await scratch()
  await initTestRepository(root)
  return root
}

test("request delivery sees live runs and same-slug reviews across linked checkouts", async () => {
  const { root, checkout } = await linkedCheckout()
  const release = await acquireLock(root, REVIEWED)
  try {
    expect(await inFlightRefusal(checkout, NEXT, DELIVERING)).toContain(root)
  } finally {
    await release()
  }
  await inReview(checkout, NEXT)
  const refusal = await inFlightRefusal(root, NEXT, DELIVERING)
  expect(refusal).toContain(checkout)
  expect(refusal).toContain(URL)
  expect(await inFlightRefusal(checkout, NEXT, DELIVERING)).toBeUndefined()
})

test("request delivery fails closed if it cannot list the repository's worktrees", async () => {
  expect(await inFlightRefusal(await scratch(), NEXT, DELIVERING)).toContain("could not tell")
})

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
  const root = await repository()
  await inReview(root, REVIEWED)
  expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBe(
    `refused: ${REVIEWED} is in review at ${URL}; with request delivery one plan is in flight at a time, so ${NEXT} starts after that request is merged`,
  )
})

test("with request delivery a plan is refused while another plan's run holds its live lock", async () => {
  const root = await repository()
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
  const root = await repository()
  expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBeUndefined()
  await inReview(root, NEXT)
  await saveCheckpoint(root, baseCheckpoint(root, { slug: REVIEWED, phase: "stopped" }))
  expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBeUndefined()
})

test("local delivery never refuses a plan as in flight", async () => {
  const root = await repository()
  await inReview(root, REVIEWED)
  expect(await inFlightRefusal(root, NEXT, LOCAL)).toBeUndefined()
})

test("with request delivery a plan is refused while another plan is repairing or starting", async () => {
  const root = await repository()
  const releaseRepair = await acquireSelfRepairLock(root, REVIEWED)
  try {
    expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBe(
      `refused: ${REVIEWED} is repairing; with request delivery one plan is in flight at a time, so ${NEXT} starts after ${REVIEWED} is delivered and its request is merged`,
    )
  } finally {
    await releaseRepair()
  }
  const releaseAdmission = await acquireAdmissionLock(root, REVIEWED)
  try {
    expect(await inFlightRefusal(root, NEXT, DELIVERING)).toBe(
      `refused: ${REVIEWED} is starting; with request delivery one plan is in flight at a time, so ${NEXT} starts after ${REVIEWED} is delivered and its request is merged`,
    )
  } finally {
    await releaseAdmission()
  }
})

function settledOutcome(started: FactoryStart): Promise<string> {
  if (started.kind === "refused") {
    return Promise.resolve(started.message)
  }
  return started.outcome.catch((error: unknown) => String(error))
}

test("concurrent startFactory calls under request delivery serialize so only one checks in-flight refusal at a time", async () => {
  const root = await repository()
  const depsOf = (slug: string): FactoryDeps => ({
    root,
    plan: {
      slug,
      relPath: `docs/plans/${slug}/PLAN.md`,
      tasks: [],
    } as never,
    config: DELIVERING,
    toolCalling: "code-mode",
    api: { modelGrammar: { accepts: () => true, invalid: () => "" } } as never,
    [INVOKING_SESSION_ID_KEY]: "parent-1",
    log: () => undefined,
  })
  const concurrent = await Promise.all([startFactory(depsOf(REVIEWED)), startFactory(depsOf(NEXT))])
  const concurrentOutcomes = await Promise.all(concurrent.map(settledOutcome))
  expect(concurrentOutcomes).toHaveLength(2)
  expect(
    concurrentOutcomes.filter((text) =>
      text.includes("with request delivery one plan is in flight at a time"),
    ).length,
  ).toBeLessThanOrEqual(1)
  expect(await factoryStateSlugs(root)).not.toContain("delivery.guard")
  expect(await factoryStateSlugs(root)).not.toContain("factory-delivery.guard")
})
