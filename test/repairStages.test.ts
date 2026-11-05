/** Repairs a host drives itself: no coordinator, workers on the conversation, the same budgets and proofs. */
import { afterEach, expect, test } from "bun:test"
import { PARENT_ID_KEY } from "../src/externalKeys.ts"
import { noop } from "../src/noop.ts"
import { RepairAgents } from "../src/repairAgent.ts"
import { failedReport } from "./developerReport.ts"
import { closeRepairFixtures, FAST_RETRIES, fixture } from "./repairCommandFixture.ts"

afterEach(closeRepairFixtures)

const CONVERSATION = "invoking-session"
const REQUEST = "repair plan 4"
const MAIN_MODEL = "test/main#high"
const ARCHITECT_MODEL = "test/architect"
const ORCHESTRATOR_MODEL = "test/orchestrator"
const NO_FEEDBACK = "refused: this conversation has no admitted repair subagent"
const TWO_PASSES = 2

/** Repair agents of a host that drives its stages, over the fixture's sessions. */
function hostDrivenRepairs(
  h: Awaited<ReturnType<typeof fixture>>,
  modelExists: (model: string) => Promise<boolean> = () => Promise.resolve(true),
) {
  const api = {
    ...h.api,
    environment: () => Promise.resolve(),
    clearEnvironment: () => Promise.resolve(),
  }
  return new RepairAgents({ api, modelExists, toolCalling: "direct", drivesStages: true }, {})
}

/** The titles and parents of every session a repair created. */
function created(h: Awaited<ReturnType<typeof fixture>>) {
  return [...h.sessions.values()].map((session) => ({
    title: String(session.title),
    [PARENT_ID_KEY]: session[PARENT_ID_KEY],
  }))
}

test("a host-driven repair spawns no coordinator and parents its workers on the conversation", async () => {
  const h = await fixture()
  const repairs = hostDrivenRepairs(h)
  const verified = await repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, {
    signal: new AbortController().signal,
  })
  expect(created(h)).toEqual([
    { title: `Architect: Makina repair · ${MAIN_MODEL}`, [PARENT_ID_KEY]: CONVERSATION },
    { title: `Architect review: Makina repair · ${MAIN_MODEL}`, [PARENT_ID_KEY]: CONVERSATION },
  ])
  // No model wrote a summary, so the host's verified detail appears exactly once.
  expect(verified.split("Targeted plans repaired")).toHaveLength(TWO_PASSES)
  expect(verified).not.toEndWith("\n")
  expect(repairs.isPending(CONVERSATION)).toBe(false)
  const prompts = h.prompt.mock.calls.map(([input]) => input.text)
  expect(prompts.filter((text) => text.includes("Orchestrator focus"))).toEqual([])
  const notices = h.synthetic.mock.calls.map(([input]) => input)
  expect(notices.some((input) => input.sessionID === CONVERSATION)).toBe(true)
})

test("a host-driven repair neither resolves nor proves an orchestrator model", async () => {
  const h = await fixture()
  await h.configure(
    `\n[models]\narchitect = "${ARCHITECT_MODEL}"\norchestrator = "${ORCHESTRATOR_MODEL}"\n`,
  )
  // An inherited role would read the selection, and the catalog lacks the orchestrator model.
  h.setInfo({})
  const lookups: string[] = []
  const repairs = hostDrivenRepairs(h, (model) => {
    lookups.push(model)
    return Promise.resolve(model === ARCHITECT_MODEL)
  })
  expect(
    await repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, {
      signal: new AbortController().signal,
    }),
  ).toContain("independently verified")
  expect(lookups).toContain(ARCHITECT_MODEL)
  expect(lookups).not.toContain(ORCHESTRATOR_MODEL)
})

test("a host-driven repair stays bounded by integration_review_iterations", async () => {
  const h = await fixture()
  await h.configure(
    `[caps]\nagent_retries = 1\nagent_retry_backoff_ms = 1\nintegration_review_iterations = ${TWO_PASSES}\n`,
  )
  h.setWorker(() => Promise.resolve(failedReport("proof fails", ["probe"], ["proof fails"])))
  const repairs = hostDrivenRepairs(h)
  await expect(
    repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, {
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("Architect could not close the repair")
  expect(created(h)).toHaveLength(TWO_PASSES)
  expect(repairs.isPending(CONVERSATION)).toBe(false)
})

test("a stop during a host-driven repair rejects with its cause and frees the conversation", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  const controller = new AbortController()
  const stop = new Error("stop requested")
  h.setWorker(() => {
    controller.abort(stop)
    return Promise.reject(stop)
  })
  const repairs = hostDrivenRepairs(h)
  await expect(
    repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, { signal: controller.signal }),
  ).rejects.toThrow("stop requested")
  expect(repairs.isPending(CONVERSATION)).toBe(false)
  expect(created(h)).toHaveLength(1)
})

test("host-driven feedback needs an admitted repair and refuses a second driver", async () => {
  const h = await fixture()
  const repairs = hostDrivenRepairs(h)
  const { signal } = new AbortController()
  await expect(repairs.feedback(CONVERSATION, signal)).rejects.toThrow(NO_FEEDBACK)
  const release = Promise.withResolvers<void>()
  const working = Promise.withResolvers<void>()
  h.setWorker(async () => {
    working.resolve()
    await release.promise
    return failedReport("proof fails", ["probe"], ["proof fails"])
  })
  const running = repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, { signal })
  await working.promise
  await expect(repairs.feedback(CONVERSATION, signal)).rejects.toThrow(
    "refused: repair feedback is already being awaited",
  )
  await expect(
    repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, { signal }),
  ).rejects.toThrow("refused: a repair subagent is already pending in this conversation")
  release.resolve()
  await running.catch(noop)
  expect(repairs.isPending(CONVERSATION)).toBe(false)
})
