import { expect, test } from "bun:test"
import { REPAIR_COMMAND_NAME } from "@makina/core/commandText.ts"
import { draftRepairScope } from "@makina/core/draftRepair.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { branchExists, revParse } from "@makina/core/gitRepository.ts"
import { noop } from "@makina/core/noop.ts"
import type { Planning } from "@makina/core/planning.ts"
import { MAX_DECISION_HEADER_CHARACTERS } from "@makina/core/planningQuestion.ts"
import { PLANNING_RECORD_EXTENSION } from "@makina/core/planningRecordRead.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import { sh } from "@makina/core/test/execution.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import type { PlanningApi } from "./planningApi.ts"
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

const DISCOVERY_CORRECTION = "Format correction only, not a new discovery:"
const LONG_HEADER = "a header that is far too long"
const DISCARD_LINE = /^To discard it: (?<command>.+)$/mu

registerDirectPlanningHooks()

/** The format-correction turns sent to discovery sessions. */
function corrections(api: PlanningApi): string[] {
  return api.prompts.filter((text) => text.startsWith(DISCOVERY_CORRECTION))
}

test(
  "a malformed discovery reply is corrected once in its own session and the corrected proposal is authored",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.discoveryReplies.push(
      proposal({ decisions: [{ ...width, header: LONG_HEADER }] }),
      proposal({ decisions: [width] }),
    )
    const run = plan(planner, { ask: () => Promise.resolve(["64-bit"]) })
    await run.settled
    expect(discoveries(api)).toBe(1)
    const [correction, ...more] = corrections(api)
    expect(more).toEqual([])
    expect(correction).toContain(
      `discovery proposal is invalid: decision 1 header must be at most ${MAX_DECISION_HEADER_CHARACTERS} characters`,
    )
    expect(correction).toContain('"decisions":[')
    expect(run.asked).toEqual([[width]])
    expect((await listPlanningRecords(root)).map((record) => record.branch)).toEqual([
      "plans/math-tools",
    ])
  },
  TEST_TIMEOUT_MS,
)

test("a discovery reply still invalid after its one correction fails closed with the parse error", async () => {
  const { root, api, planner } = await plannerFor()
  const before = await revParse(root, "HEAD")
  const invalid = proposal({ decisions: [{ ...width, header: LONG_HEADER }] })
  api.discoveryReplies.push(invalid, invalid, proposal())
  const run = plan(planner)
  await run.settled
  expect(corrections(api)).toHaveLength(1)
  // The third reply was never asked for: no second correction.
  expect(api.discoveryReplies).toEqual([proposal()])
  expect(run.asked).toEqual([])
  expect(reports(api)).toEqual([
    expect.stringContaining(
      `Planning failed: discovery proposal is invalid: decision 1 header must be at most ${MAX_DECISION_HEADER_CHARACTERS} characters`,
    ),
  ])
  expect(await listPlanningRecords(root)).toEqual([])
  expect(await revParse(root, "HEAD")).toBe(before)
})

test("a format correction cannot turn a declined goal into a proposal", async () => {
  const { root, api, planner } = await plannerFor()
  api.discoveryReplies.push(JSON.stringify({ rejected: "duplicate", notes: "x" }), proposal())
  await plan(planner).settled
  expect(corrections(api)).toHaveLength(1)
  expect(reports(api)).toEqual([
    expect.stringContaining(
      "Planning failed: planning discovery format correction discarded a rejection",
    ),
  ])
  expect(await listPlanningRecords(root)).toEqual([])
})

test(
  "a malformed revision is corrected once and the corrected revision is authored",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.discoveryReplies.push(
      proposal({ decisions: [width] }),
      JSON.stringify({ slug: "narrow-math", plans: [core] }),
      proposal({ slug: "narrow-math" }),
    )
    await plan(planner, { ask: () => Promise.resolve(["32-bit"]) }).settled
    expect(discoveries(api)).toBe(2)
    expect(corrections(api)).toEqual([expect.stringContaining("decisions must be an array")])
    expect((await listPlanningRecords(root)).map((record) => record.branch)).toEqual([
      "plans/narrow-math",
    ])
  },
  TEST_TIMEOUT_MS,
)

test("a revision still invalid after its one correction fails closed with the parse error", async () => {
  const { root, api, planner } = await plannerFor()
  api.discoveryReplies.push(proposal({ decisions: [width] }), "no json", "still none", proposal())
  await plan(planner, { ask: () => Promise.resolve(["32-bit"]) }).settled
  expect(corrections(api)).toHaveLength(1)
  expect(api.discoveryReplies).toEqual([proposal()])
  expect(reports(api)).toEqual([
    expect.stringContaining("Planning failed: discovery reply is not exactly one JSON object"),
  ])
  expect(await listPlanningRecords(root)).toEqual([])
})

/** A planning whose batch ran out of its review budget, with the report that names what remains. */
async function failedBatch(context: { api: PlanningApi; planner: Planning }): Promise<string> {
  const { api, planner } = context
  api.controls.add("failReview")
  api.discoveryReplies.push(proposal())
  await plan(planner).settled
  api.controls.delete("failReview")
  return reports(api).at(-1) ?? ""
}

test(
  "a batch that exhausts its review budget is kept, and the report names what remains and both ways out",
  async () => {
    const context = await plannerFor()
    const { root } = context
    const report = await failedBatch(context)
    const [record] = await listPlanningRecords(root)
    expect(record?.readyOid).toBeUndefined()
    const reference = `planning:math-tools/${record?.plans[0]?.slug}`
    expect(report).toContain(
      `Remains: branch plans/math-tools, checkout ${record?.directory}, record ${record?.directory}${PLANNING_RECORD_EXTENSION}, reserved plans 0001-math-core.`,
    )
    expect(report).toContain(`To continue it: /${REPAIR_COMMAND_NAME} ${reference}`)
    expect(report).toContain("Planning failed: plan review budget exhausted for 0001-math-core")
    // The cause comes last, so a long one cannot push the ways out off a cut transcript.
    expect(report.indexOf("To discard it:")).toBeLessThan(report.indexOf("Planning failed:"))
    const scope = await draftRepairScope(root, `/${REPAIR_COMMAND_NAME} ${reference}`)
    expect(scope?.record.branch).toBe("plans/math-tools")
  },
  TEST_TIMEOUT_MS,
)

test(
  "the discard command the report names leaves nothing behind, and the same planning then starts clean",
  async () => {
    const context = await plannerFor()
    const { root, api, planner } = context
    const report = await failedBatch(context)
    const [record] = await listPlanningRecords(root)
    const command = DISCARD_LINE.exec(report)?.groups?.command ?? ""
    expect((await sh(root, command)).code).toBe(0)
    expect(await branchExists(root, "plans/math-tools")).toBe(false)
    expect(await pathPresent(record?.directory ?? "")).toBe(false)
    expect(await pathPresent(`${record?.directory}${PLANNING_RECORD_EXTENSION}`)).toBe(false)
    expect(await listPlanningRecords(root)).toEqual([])
    api.discoveryReplies.push(proposal())
    await plan(planner).settled
    expect(reports(api).at(-1)).toContain("Planning branch plans/math-tools is ready")
    expect((await listPlanningRecords(root))[0]?.plans[0]?.slug).toBe("0001-math-core")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a retry after a failed batch tells discovery it covers no goal and is authored beside it",
  async () => {
    const context = await plannerFor()
    const { root, api, planner } = context
    await failedBatch(context)
    api.discoveryReplies.push(proposal())
    await plan(planner).settled
    const [, retry] = api.prompts.filter((text) => text.includes("You are the discovery architect"))
    expect(retry).toContain('The pending branches ["plans/math-tools"] have no reviewed head')
    expect(retry).toContain("never decline this goal as a duplicate of them")
    const records = await listPlanningRecords(root)
    const batch = (branch: string) => records.find((record) => record.branch === branch)
    expect(records).toHaveLength(2)
    expect(batch("plans/math-tools")?.readyOid).toBeUndefined()
    expect(batch("plans/math-tools-2")?.readyOid).toBeDefined()
    expect(batch("plans/math-tools-2")?.plans[0]?.slug).toBe("0002-math-core")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a reviewed pending batch is not named as covering nothing",
  async () => {
    const { api, planner } = await plannerFor()
    api.discoveryReplies.push(
      proposal(),
      JSON.stringify({ rejected: "duplicate of the ready batch" }),
    )
    await plan(planner).settled
    await plan(planner).settled
    expect(api.prompts.some((text) => text.includes("have no reviewed head"))).toBe(false)
    expect(reports(api).at(-1)).toContain("Planning declined: duplicate of the ready batch")
  },
  TEST_TIMEOUT_MS,
)

test(
  "a stop during authoring reports the batch it left",
  async () => {
    const { root, api, planner } = await plannerFor()
    const controller = new AbortController()
    api.discoveryReplies.push(proposal())
    const started = Promise.withResolvers<void>()
    api.packetStarted = () => {
      started.resolve()
      return new Promise(noop)
    }
    const run = plan(planner, { signal: controller.signal })
    await within(started.promise, "the authoring packet's start", STEP_WAIT_MS)
    controller.abort(new Error("stop requested"))
    await run.settled
    const [report] = reports(api)
    expect(report).toContain("Planning left batch plans/math-tools unreviewed")
    expect(report).toContain("Planning stopped before a planning branch was ready: stop requested")
    expect(run.phases.at(-1)).toBeUndefined()
    expect((await listPlanningRecords(root))[0]?.readyOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)
