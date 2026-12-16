/** Repairs the host drives itself: workers on the conversation, bounded budgets and host proofs. */
import { afterEach, expect, test } from "bun:test"
import { PARENT_ID_KEY } from "@makina/core/externalKeys.ts"
import { MAX_ROLE_SESSION_RECOVERIES } from "@makina/core/factoryRoleSessions.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import { noop } from "@makina/core/noop.ts"
import type { RepairRole } from "@makina/core/repairRoles.ts"
import { SessionLostError } from "@makina/core/sessionLostError.ts"
import { completeReport, failedReport } from "@makina/core/test/developerReport.ts"
import { within } from "@makina/core/test/timing.ts"
import {
  closeRepairFixtures,
  FAST_RETRIES,
  fixture,
  hostDrivenRepairs,
} from "./repairCommandFixture.ts"
import { ACCEPT_REPAIR } from "./repairSessionHarness.ts"

afterEach(closeRepairFixtures)

const CONVERSATION = "invoking-session"
const REQUEST = "repair plan 4"
const PLAN = "0004-target"
const MAIN_MODEL = "test/main#high"
const ARCHITECT_MODEL = "test/architect"
const RETIRED_MODEL = "test/orchestrator"
const NO_FEEDBACK = "refused: this conversation has no admitted repair"
const TWO_PASSES = 2

/** The titles and parents of every session a repair created. */
function created(h: Awaited<ReturnType<typeof fixture>>) {
  return [...h.sessions.values()].map((session) => ({
    title: String(session.title),
    [PARENT_ID_KEY]: session[PARENT_ID_KEY],
  }))
}

test("a stalled proof notice cannot hold repair verification open", async () => {
  const h = await fixture()
  const held = Promise.withResolvers<void>()
  const requests: AbortSignal[] = []
  h.synthetic.mockImplementation((input, options?: { signal?: AbortSignal }) => {
    if (input.description?.startsWith("Repair proof ") && options?.signal) {
      requests.push(options.signal)
      return held.promise
    }
    return Promise.resolve()
  })
  const repairs = hostDrivenRepairs(h)
  const proof = repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, {
    signal: new AbortController().signal,
  })
  try {
    expect(await within(proof, "repair proof while chat is stalled")).toContain("Repair verified")
    expect(requests).toHaveLength(1)
    expect(requests[0]?.aborted).toBe(true)
  } finally {
    held.resolve()
    await within(proof, "repair cleanup")
  }
})

test("a repair spawns only its two roles and parents them on the conversation", async () => {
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
  expect(verified.split("Repair verified")).toHaveLength(TWO_PASSES)
  expect(verified).not.toEndWith("\n")
  expect(repairs.isPending(CONVERSATION)).toBe(false)
  const notices = h.synthetic.mock.calls.map(([input]) => input)
  expect(notices.some((input) => input.sessionID === CONVERSATION)).toBe(true)
})

test("an automatic repair's named scope is repaired, though its blocker text reads like a plan span", async () => {
  const h = await fixture()
  const repairs = hostDrivenRepairs(h)
  const request = `Repair the run of docs/plans/${PLAN}, which stopped on this blocker: I did not read the check's body (lines 121 onward)`
  await expect(
    repairs.repairAutomatically(h.root, CONVERSATION, request, {
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("repair names plans 121 and onwards")
  expect(
    await repairs.repairAutomatically(h.root, CONVERSATION, request, {
      signal: new AbortController().signal,
      scope: [PLAN],
    }),
  ).toContain("Repair verified")
})

test("an automatic repair's named scope that is no published plan is refused before any role runs", async () => {
  const h = await fixture()
  const repairs = hostDrivenRepairs(h)
  await expect(
    repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, {
      signal: new AbortController().signal,
      scope: ["0099-missing"],
    }),
  ).rejects.toThrow("refused: repair names plan 0099-missing, which is not a published plan")
  expect(created(h)).toEqual([])
  expect(repairs.isPending(CONVERSATION)).toBe(false)
})

test("a repair neither resolves nor proves a retired orchestrator model", async () => {
  const h = await fixture()
  await h.configure(
    `\n[models]\narchitect = "${ARCHITECT_MODEL}"\norchestrator = "${RETIRED_MODEL}"\n`,
  )
  // An inherited role would read the selection, and the catalog lacks the retired role's model.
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
  ).toContain("Repair verified")
  expect(lookups).toContain(ARCHITECT_MODEL)
  expect(lookups).not.toContain(RETIRED_MODEL)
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

test("a role session lost in either stage restarts it and spends no pass of a one-pass repair", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  const lost = new Set<RepairRole>()
  h.setWorker((role) => {
    if (!lost.has(role)) {
      lost.add(role)
      return Promise.reject(new SessionLostError("role session deleted"))
    }
    if (role === "reviewer") {
      return Promise.resolve(ACCEPT_REPAIR)
    }
    return Promise.resolve(completeReport("Verified repair committed."))
  })
  const repairs = hostDrivenRepairs(h)
  expect(
    await repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, {
      signal: new AbortController().signal,
    }),
  ).toContain("Repair verified")
  expect(created(h).map((session) => session.title.split(":")[0])).toEqual([
    "Architect",
    "Architect",
    "Architect review",
    "Architect review",
  ])
  const notices = h.synthetic.mock.calls.map(([input]) => String(input.description))
  expect(notices).toContain(
    "A repair architect role session disappeared; the host is restarting the stage in a fresh session.",
  )
  expect(notices).toContain(
    "A repair review role session disappeared; the host is restarting the stage in a fresh session.",
  )
})

test("lost role sessions past the shared budget fail the repair naming the loss", async () => {
  const h = await fixture()
  await h.configure(FAST_RETRIES)
  h.setWorker(() => Promise.reject(new SessionLostError("role session deleted")))
  const repairs = hostDrivenRepairs(h)
  await expect(
    repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, {
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow(
    "Role session recovery budget exhausted: A repair architect role session disappeared: role session deleted",
  )
  expect(created(h)).toHaveLength(MAX_ROLE_SESSION_RECOVERIES + 1)
  expect(repairs.isPending(CONVERSATION)).toBe(false)
  expect(await statusClean(h.root)).toBe(true)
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
  await within(working.promise, "the repair worker's turn")
  await expect(repairs.feedback(CONVERSATION, signal)).rejects.toThrow(
    "refused: repair feedback is already being awaited",
  )
  await expect(
    repairs.repairAutomatically(h.root, CONVERSATION, REQUEST, { signal }),
  ).rejects.toThrow("refused: a repair is already pending in this conversation")
  release.resolve()
  await running.catch(noop)
  expect(repairs.isPending(CONVERSATION)).toBe(false)
})
