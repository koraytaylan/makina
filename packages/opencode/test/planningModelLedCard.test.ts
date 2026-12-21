/**
 * The card of a model-led planning: the chat's model calls the plan tool, and the conversation's
 * planning run keeps one card from its first operation until it ends, with a row for each role
 * session, saying it waits for the chat between operations. A planning that did not end with a
 * reviewed batch keeps its card with why.
 */
import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import { makinaStateHome } from "@makina/core/stateHome.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { readWorkCards, type StoredWorkCard } from "@makina/core/workCards.ts"
import { neutralView } from "./neutralSession.ts"
import type { PlanningApi } from "./planningApi.ts"
import { signal } from "./planningApiState.ts"
import {
  core,
  plannerFor,
  registerDirectPlanningHooks,
  TEST_TIMEOUT_MS,
} from "./planningDirectFixture.ts"

registerDirectPlanningHooks()

/** Polls for a write the card makes in the background. */
const POLLS = { attempts: 500, intervalMs: 10 }
const OBJECTIVE = "Build math"

/** The planning cards of `root` as a view reads them. */
async function planningCards(root: string): Promise<StoredWorkCard[]> {
  return (await readWorkCards(root)).cards.filter((card) => card.operation?.name === "Planning")
}

/** The states of the role rows of `card`. */
function roleStates(card: StoredWorkCard | undefined): string[] {
  return (card?.operation?.agents ?? []).map((agent) => agent.state)
}

/** Whether `card` waits for the chat. */
function waitsForChat(card: StoredWorkCard): boolean {
  return card.operation?.state === "chat"
}

/** Resolves with the one planning card of `root` once `ready` holds for it. */
async function cardWhere(
  root: string,
  ready: (card: StoredWorkCard) => boolean,
): Promise<StoredWorkCard | undefined> {
  await pollUntil(async () => (await planningCards(root)).some(ready), POLLS)
  return (await planningCards(root)).find(ready)
}

/** Resolves once no planning card of `root` is left. */
async function noCards(root: string): Promise<boolean> {
  return await pollUntil(async () => (await planningCards(root)).length === 0, POLLS)
}

function discover(planner: Pick<Planning, "execute">, sessionId: string): Promise<unknown> {
  return planner.execute(sessionId, { action: "discover", objective: OBJECTIVE }, signal())
}

function author(
  planner: Pick<Planning, "execute">,
  sessionId: string,
  plans: unknown = [core],
): Promise<unknown> {
  return planner.execute(sessionId, { action: "author", slug: "math-tools", plans }, signal())
}

/** Holds the fake's discovery turn until the returned function runs, resolving `started` when it is held. */
function heldDiscovery(api: PlanningApi): { started: Promise<void>; release: () => void } {
  let release: () => void = noop
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    api.discoveryStarted = resolve
  })
  api.holdDiscovery = () => gate
  return { started, release }
}

test(
  "a model-led discovery opens a planning card with its role's row, which says it waits for the chat once the operation ended",
  async () => {
    const { root, api, planner } = await plannerFor()
    const held = heldDiscovery(api)
    const sessionId = crypto.randomUUID()
    const discovering = discover(planner, sessionId)
    await held.started
    const during = await cardWhere(root, (card) => roleStates(card).includes("running"))
    expect(during).toMatchObject({
      title: OBJECTIVE,
      stage: "discovering",
      stale: false,
      operation: { state: "working" },
    })
    expect(roleStates(during)).toEqual(["running"])
    held.release()
    await discovering
    const waiting = await cardWhere(root, waitsForChat)
    expect(waiting).toMatchObject({ stage: "deciding", note: expect.stringContaining("chat") })
    expect(roleStates(waiting)).toEqual(["done"])
  },
  TEST_TIMEOUT_MS,
)

test(
  "authoring shows its phase and every role it runs, and the card is gone once the batch is ready",
  async () => {
    const { root, api, planner } = await plannerFor()
    const sessionId = crypto.randomUUID()
    await discover(planner, sessionId)
    const widest: number[] = []
    let authoring: StoredWorkCard | undefined
    api.packetStarted = async () => {
      authoring = await cardWhere(root, (card) => card.stage === "authoring")
      widest.push(roleStates(authoring).length)
    }
    const result = (await author(planner, sessionId)) as { branch: string }
    expect(result.branch).toBe("plans/math-tools")
    expect(authoring).toMatchObject({ stage: "authoring", note: "The architects write 1 plan." })
    expect(Math.max(...widest)).toBeGreaterThan(1)
    expect(await noCards(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "an authoring refused before any branch leaves the run and its card open, waiting for the chat, until a retry is ready",
  async () => {
    const { root, planner } = await plannerFor()
    const sessionId = crypto.randomUUID()
    await discover(planner, sessionId)
    await expect(author(planner, sessionId, "not plans")).rejects.toThrow()
    const waiting = await cardWhere(root, waitsForChat)
    expect(waiting?.note).toStartWith("The last authoring call failed:")
    // Dropping a command's request is no end: the run it began is still the conversation's.
    planner.abandon(sessionId)
    expect(await planningCards(root)).toHaveLength(1)
    await author(planner, sessionId)
    expect(await noCards(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a failed discovery and a failed authoring after the branch exists both keep why",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.controls.add("mutateDiscovery")
    await expect(discover(planner, crypto.randomUUID())).rejects.toThrow()
    const failed = await cardWhere(root, (card) => card.operation?.state === "failed")
    expect(failed?.operation?.retry).toMatchObject({ kind: "plan", target: OBJECTIVE })
    api.controls.delete("mutateDiscovery")
    const sessionId = crypto.randomUUID()
    await discover(planner, sessionId)
    expect(await planningCards(root)).toHaveLength(1)
    api.controls.add("failedPreflight")
    await expect(author(planner, sessionId)).rejects.toThrow("Plan feasibility failed")
    const unreviewed = await cardWhere(root, (card) => card.operation?.state === "failed")
    expect(unreviewed?.operation?.retry).toMatchObject({ kind: "repair" })
    expect(await planningCards(root)).toHaveLength(1)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a new begin that replaces an idle decomposition ends its card",
  async () => {
    const { root, planner } = await plannerFor()
    const sessionId = crypto.randomUUID()
    await discover(planner, sessionId)
    expect(await planningCards(root)).toHaveLength(1)
    planner.begin(sessionId)
    expect(await noCards(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "unloading the planner leaves the card of a run waiting for its chat as interrupted",
  async () => {
    const { root, planner } = await plannerFor()
    await discover(planner, crypto.randomUUID())
    expect(await planningCards(root)).toHaveLength(1)
    await planner.dispose()
    expect((await planningCards(root)).map((card) => card.operation?.state)).toEqual([
      "interrupted",
    ])
  },
  TEST_TIMEOUT_MS,
)

test(
  "a card that cannot be written is logged and the planning goes on to a ready branch",
  async () => {
    const { api } = await plannerFor()
    // A file where the cards' directory belongs: every card write fails.
    const blocked = join(makinaStateHome(), "workcards")
    await mkdir(dirname(blocked), { recursive: true })
    await writeFile(blocked, "not a directory")
    const logs: string[] = []
    const planner = new Planning(
      neutralView(api),
      () => Promise.resolve(true),
      (line) => logs.push(line),
      {
        toolCalling: "direct",
      },
    )
    api.planner = planner
    try {
      const sessionId = crypto.randomUUID()
      await discover(planner, sessionId)
      const result = (await author(planner, sessionId)) as { branch: string }
      expect(result.branch).toBe("plans/math-tools")
      expect(logs.some((line) => line.includes("could not be saved"))).toBe(true)
    } finally {
      await planner.dispose()
    }
  },
  TEST_TIMEOUT_MS,
)
