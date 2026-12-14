import { expect, test } from "bun:test"
import { APPROVE_COMMAND_NAME } from "@makina/core/commandText.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { noop } from "@makina/core/noop.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { signal } from "./planningApiState.ts"
import {
  core,
  discoveries,
  plan,
  plannerFor,
  proposal,
  registerDirectPlanningHooks,
  reports,
  TEST_TIMEOUT_MS,
  width,
} from "./planningDirectFixture.ts"

registerDirectPlanningHooks()

test(
  "a proposal without decisions goes straight to authoring and reports the ready branch",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.discoveryReplies.push(proposal())
    const run = plan(planner)
    await run.settled
    expect(run.asked).toEqual([])
    expect(run.phases).toEqual([
      { phase: "discovering" },
      { phase: "authoring", plans: 1 },
      { phase: "ready", branch: "plans/math-tools" },
    ])
    const [record] = await listPlanningRecords(root)
    expect(record?.readyOid).toBeDefined()
    expect(reports(api)).toEqual([
      expect.stringContaining(
        `Planning branch plans/math-tools is ready at ${record?.readyOid} with 1 plan(s); reviewed with no medium-or-higher findings. Approve with /${APPROVE_COMMAND_NAME} plans/math-tools.`,
      ),
    ])
    expect(api.prompts.some((text) => text.includes('"decisions":[]'))).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "recommended answers need no revision, and each plan objective carries the decisions",
  async () => {
    const { api, planner } = await plannerFor()
    api.discoveryReplies.push(proposal({ decisions: [width] }))
    const run = plan(planner, { ask: () => Promise.resolve(["64-bit"]) })
    await run.settled
    expect(run.asked).toEqual([[width]])
    expect(discoveries(api)).toBe(1)
    expect(run.phases.map((phase) => phase?.phase)).toEqual([
      "discovering",
      "deciding",
      "authoring",
      "ready",
    ])
    expect(
      api.prompts.some(
        (text) =>
          text.startsWith("You are the architect OWNER") &&
          text.includes("User decision: Which integer width? → 64-bit"),
      ),
    ).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "an answer against the recommendation triggers exactly one revision, whose proposal is authored",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.discoveryReplies.push(proposal({ decisions: [width] }), proposal({ slug: "narrow-math" }))
    const run = plan(planner, { ask: () => Promise.resolve(["32-bit"]) })
    await run.settled
    expect(discoveries(api)).toBe(2)
    const revision = api.prompts.filter((text) => text.includes("The user has decided:"))
    expect(revision).toHaveLength(1)
    expect(revision[0]).toContain("User decision: Which integer width? → 32-bit")
    expect((await listPlanningRecords(root)).map((record) => record.branch)).toEqual([
      "plans/narrow-math",
    ])
    expect(reports(api)).toEqual([
      expect.stringContaining("Planning branch plans/narrow-math is ready"),
    ])
  },
  TEST_TIMEOUT_MS,
)

test("a revision that still asks decisions fails closed without a branch", async () => {
  const { root, api, planner } = await plannerFor()
  const before = await revParse(root, "HEAD")
  api.discoveryReplies.push(
    proposal({ decisions: [width] }),
    proposal({ decisions: [width] }),
    proposal({ decisions: [width] }),
  )
  const run = plan(planner, { ask: () => Promise.resolve(["32-bit"]) })
  await run.settled
  expect(run.asked).toHaveLength(1)
  expect(reports(api)).toEqual([
    expect.stringContaining(
      "Planning failed: the revised discovery proposal still asks decisions after the user answered",
    ),
  ])
  expect(run.phases.at(-1)).toBeUndefined()
  expect(await listPlanningRecords(root)).toEqual([])
  expect(await revParse(root, "HEAD")).toBe(before)
})

test("unanswered decisions cancel with a summary and release the conversation's planning", async () => {
  const { root, api, planner } = await plannerFor()
  const sessionId = crypto.randomUUID()
  api.discoveryReplies.push(proposal({ decisions: [width] }))
  const run = plan(planner, { sessionId })
  await run.settled
  expect(reports(api)).toEqual([
    expect.stringContaining(
      "Planning cancelled: 1 decision(s) unanswered, so no planning branch was created.\n- Which integer width? (options: 32-bit | 64-bit; recommended: 64-bit)",
    ),
  ])
  expect(run.phases.at(-1)).toBeUndefined()
  expect(await listPlanningRecords(root)).toEqual([])
  // Released: the same conversation may plan again at once.
  api.discoveryReplies.push(JSON.stringify({ rejected: "nothing to plan" }))
  await plan(planner, { sessionId }).settled
  expect(reports(api).at(-1)).toContain("Planning declined: nothing to plan")
})

test("answers that do not match the questions fail closed", async () => {
  const { root, api, planner } = await plannerFor()
  api.discoveryReplies.push(proposal({ decisions: [width] }))
  await plan(planner, { ask: () => Promise.resolve(["64-bit", "extra"]) }).settled
  expect(reports(api)).toEqual([
    expect.stringContaining("Planning failed: the answers do not match the 1 planning question(s)"),
  ])
  expect(await listPlanningRecords(root)).toEqual([])
})

test("an abort while the user decides stops the planning even when the dialog never settles", async () => {
  const { root, api, planner } = await plannerFor()
  const sessionId = crypto.randomUUID()
  const controller = new AbortController()
  api.discoveryReplies.push(proposal({ decisions: [width] }))
  const asking = Promise.withResolvers<void>()
  const run = plan(planner, {
    sessionId,
    signal: controller.signal,
    ask: () => {
      asking.resolve()
      return new Promise(noop)
    },
  })
  await within(asking.promise, "the planning's first question", STEP_WAIT_MS)
  controller.abort(new Error("stop requested"))
  await run.settled
  expect(reports(api)).toEqual([
    expect.stringContaining("Planning stopped before a planning branch was ready: stop requested"),
  ])
  expect(await listPlanningRecords(root)).toEqual([])
  // Released: the conversation may plan again, and that planning settles on its own report.
  await plan(planner, { sessionId }).settled
})

test("a declined proposal, or one malformed even after its correction, reports without a branch", async () => {
  const { root, api, planner } = await plannerFor()
  api.discoveryReplies.push(JSON.stringify({ rejected: "already implemented" }), "no json", "none")
  await plan(planner).settled
  await plan(planner).settled
  expect(reports(api)).toEqual([
    expect.stringContaining("Planning declined: already implemented"),
    expect.stringContaining("Planning failed: discovery reply is not exactly one JSON object"),
  ])
  expect(await listPlanningRecords(root)).toEqual([])
})

test("a conversation already planning refuses direct planning at once", async () => {
  const { api, planner } = await plannerFor()
  const sessionId = crypto.randomUUID()
  api.discoveryReplies.push(proposal({ decisions: [width] }))
  const asking = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<readonly string[] | undefined>()
  const run = plan(planner, {
    sessionId,
    ask: () => {
      asking.resolve()
      return answer.promise
    },
  })
  await within(asking.promise, "the planning's first question", STEP_WAIT_MS)
  expect(() => plan(planner, { sessionId })).toThrow(
    "refused: planning is already active in this conversation",
  )
  // The model's tool in the same conversation cannot take over the held decomposition either.
  await expect(
    planner.execute(sessionId, { action: "author", slug: "math-tools", plans: [core] }, signal()),
  ).rejects.toThrow("planning operation already active in this conversation")
  answer.resolve(undefined)
  await run.settled
})

test("a tool-driven discovery in the same repository is refused while direct discovery runs", async () => {
  const { api, planner } = await plannerFor()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  api.discoveryStarted = () => started.resolve()
  api.holdDiscovery = () => release.promise
  api.discoveryReplies.push(JSON.stringify({ rejected: "held" }))
  const run = plan(planner)
  await within(started.promise, "the direct discovery's start", STEP_WAIT_MS)
  await expect(
    planner.execute(crypto.randomUUID(), { action: "discover", objective: "Other" }, signal()),
  ).rejects.toThrow("another planning workflow is active in this repository")
  release.resolve()
  await run.settled
  expect(reports(api)).toEqual([expect.stringContaining("Planning declined: held")])
})
