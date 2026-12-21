import { expect, test } from "bun:test"
import { blockerFingerprint } from "../src/gateFingerprint.ts"
import { PLAN_AUTHORIZATION_RECORD } from "../src/planPaths.ts"
import { formatDuration } from "../src/progress.ts"
import { RepairNeedsAnswersError } from "../src/repairNeedsAnswersError.ts"
import {
  freshBudget,
  isFatalRunFault,
  isRoleDeliveryFailure,
  MAX_JUDGED_SELF_REPAIRS,
  MAX_NEW_BLOCKER_REFILLS,
  MAX_SELF_REPAIR_BACKOFF_MS,
  refillOnProgress,
  repairUntilResumed,
  resumesDirectly,
  runBlockerFingerprint,
  SELF_REPAIR_BACKOFF_MS,
  type SelfRepairAdmission,
  type SelfRepairOptions,
  selfRepairInstructions,
} from "../src/selfRepair.ts"
import { mapSequentially } from "../src/sequential.ts"
import { SessionContentFilterError } from "../src/sessionContentFilterError.ts"
import { SessionInterruptedError } from "../src/sessionInterruptedError.ts"
import { SessionNoReplyError } from "../src/sessionNoReplyError.ts"
import { SessionTransportError } from "../src/sessionTransportError.ts"
import { SessionTruncatedError } from "../src/sessionTruncatedError.ts"
import { SessionTurnError } from "../src/sessionTurnError.ts"

const PLAN = "docs/plans/0001-result"
/** Earlier attempts the repair request quotes in full. */
const QUOTED_ATTEMPTS = 5

/** A loop whose repairs and admissions follow the scripted results, recording every call. */
function scripted(script: {
  repairs: Array<string | Error>
  admissions: SelfRepairAdmission[]
  signal?: AbortSignal
}) {
  const requests: string[] = []
  const delays: number[] = []
  const notices: string[] = []
  const steps: string[] = []
  const options: SelfRepairOptions = {
    planPath: PLAN,
    cause: "integration review did not close",
    repair: (instructions) => {
      requests.push(instructions)
      const next = script.repairs.shift()
      if (next === undefined) {
        throw new Error("unexpected repair")
      }
      if (next instanceof Error) {
        return Promise.reject(next)
      }
      return Promise.resolve(next)
    },
    resume: () => {
      const next = script.admissions.shift()
      if (next === undefined) {
        throw new Error("unexpected admission")
      }
      return Promise.resolve(next)
    },
    notice: (text) => {
      notices.push(text)
      return Promise.resolve()
    },
    log: () => undefined,
    signal: script.signal ?? new AbortController().signal,
    delay: (milliseconds) => {
      delays.push(milliseconds)
      steps.push(`delay ${milliseconds}`)
      return Promise.resolve()
    },
    reportWait: (note) => {
      steps.push(`report ${note}`)
    },
  }
  return { options, requests, delays, notices, steps }
}

test("a failed repair and a refused resume are retried with backoff and history until the run resumes", async () => {
  const resumed = Promise.resolve("completed: plan 0001-result")
  const loop = scripted({
    repairs: [new Error("review rejected the repair"), "repaired", "repaired again"],
    admissions: [{ refused: "refused: the checkout is not clean" }, { outcome: resumed }],
  })
  const result = await repairUntilResumed(loop.options)
  expect(result).toEqual({ outcome: resumed, resumedDirectly: false })
  const attempts = ["first repair", "second repair", "third repair"]
  expect(loop.requests).toHaveLength(attempts.length)
  expect(loop.delays).toEqual([
    0,
    SELF_REPAIR_BACKOFF_MS,
    SELF_REPAIR_BACKOFF_MS + SELF_REPAIR_BACKOFF_MS,
  ])
  expect(loop.requests[0]).toContain(
    "which stopped on this blocker:\nintegration review did not close",
  )
  expect(loop.requests[0]).not.toContain("Earlier automatic repair attempts")
  expect(loop.requests[1]).toContain("1. Blocker: integration review did not close")
  expect(loop.requests[1]).toContain("the repair did not close: review rejected the repair")
  // A refused resume becomes the blocker the next repair must remove.
  expect(loop.requests[2]).toContain(
    "which stopped on this blocker:\nrefused: the checkout is not clean",
  )
  expect(loop.requests[2]).toContain(
    "the repair was accepted but resuming was refused: refused: the checkout is not clean",
  )
  // Every repair announces itself, and each attempt after the first announces its backoff first.
  const repairing = loop.notices.filter((notice) => !notice.startsWith("Makina waits"))
  expect(repairing.map((notice) => notice.split(" (attempt")[0])).toEqual(
    attempts.map(() => `Makina is repairing the run of ${PLAN} automatically`),
  )
  const waits = loop.notices.filter((notice) => notice.startsWith("Makina waits"))
  expect(waits).toHaveLength(attempts.length - 1)
})

test("the wait before an attempt is reported to the plan's repair card, with its length and attempt, before the delay begins", async () => {
  const resumed = Promise.resolve("completed: plan 0001-result")
  const loop = scripted({
    repairs: [new Error("review rejected the repair"), "repaired"],
    admissions: [{ outcome: resumed }],
  })
  await repairUntilResumed(loop.options)
  const second = SELF_REPAIR_BACKOFF_MS
  const report = `report waits ${formatDuration(second)} before attempt 2`
  expect(loop.steps.filter((step) => step.startsWith("report "))).toEqual([report])
  expect(loop.steps.indexOf(report)).toBe(loop.steps.indexOf(`delay ${second}`) - 1)
  // The notice the chat reads names the same duration and attempt.
  expect(loop.notices).toContain(
    `Makina waits ${formatDuration(second)} before repair attempt 2 of the run of ${PLAN}.`,
  )
})

test("the first attempt waits for nothing, so it reports no wait", async () => {
  const loop = scripted({ repairs: ["repaired"], admissions: [{ outcome: Promise.resolve("ok") }] })
  await repairUntilResumed(loop.options)
  expect(loop.steps.filter((step) => step.startsWith("report "))).toEqual([])
})

test("a wait report that throws changes nothing: the loop is neither failed nor delayed and still logs it", async () => {
  const resumed = Promise.resolve("completed: plan 0001-result")
  const loop = scripted({
    repairs: [new Error("review rejected the repair"), "repaired"],
    admissions: [{ outcome: resumed }],
  })
  const logs: string[] = []
  loop.options.log = (line) => logs.push(line)
  loop.options.reportWait = () => {
    throw new Error("the card is gone")
  }
  expect(await repairUntilResumed(loop.options)).toEqual({
    outcome: resumed,
    resumedDirectly: false,
  })
  expect(loop.delays).toEqual([0, SELF_REPAIR_BACKOFF_MS])
  expect(logs.some((line) => line.includes("the card is gone"))).toBe(true)
})

test("a stop during the reported wait ends the loop without another repair, as before", async () => {
  const controller = new AbortController()
  const loop = scripted({
    repairs: [new Error("not closed")],
    admissions: [],
    signal: controller.signal,
  })
  loop.options.delay = (milliseconds) => {
    loop.delays.push(milliseconds)
    if (milliseconds > 0) {
      controller.abort(new Error("stop requested"))
    }
    return Promise.resolve()
  }
  expect(await repairUntilResumed(loop.options)).toBeUndefined()
  expect(loop.requests).toHaveLength(1)
  expect(loop.steps.filter((step) => step.startsWith("report "))).toHaveLength(1)
})

test.each([true, false])(
  "a stop in the recovery notice starts no work (direct %p)",
  async (resumeFirst) => {
    const controller = new AbortController()
    const loop = scripted({ repairs: [], admissions: [], signal: controller.signal })
    const budget = { judged: 0, remaining: 1 }
    loop.options.notice = () => {
      controller.abort()
      return Promise.resolve()
    }
    expect(await repairUntilResumed({ ...loop.options, resumeFirst, budget })).toBeUndefined()
    expect(loop.requests).toEqual([])
    expect(budget.judged).toBe(0)
  },
)

test("a pre-existing stop prevents even the direct resume announcement", async () => {
  const loop = scripted({ repairs: [], admissions: [], signal: AbortSignal.abort() })
  expect(await repairUntilResumed({ ...loop.options, resumeFirst: true })).toBeUndefined()
  expect(loop.notices).toEqual([])
})

test("an aborted signal ends the loop without another repair", async () => {
  const controller = new AbortController()
  const loop = scripted({
    repairs: [new Error("not closed")],
    admissions: [],
    signal: controller.signal,
  })
  loop.options.repair = (instructions) => {
    loop.requests.push(instructions)
    controller.abort(new Error("stop requested"))
    return Promise.reject(new Error("repair cancelled"))
  }
  expect(await repairUntilResumed(loop.options)).toBeUndefined()
  expect(loop.requests).toHaveLength(1)
})

test("a stop during the repair that would spend the budget ends the loop as a stop and spends nothing", async () => {
  const controller = new AbortController()
  const budget = { judged: MAX_JUDGED_SELF_REPAIRS - 1, remaining: 1 }
  const loop = scripted({ repairs: [], admissions: [], signal: controller.signal })
  loop.options.budget = budget
  loop.options.repair = (instructions) => {
    loop.requests.push(instructions)
    controller.abort(new Error("stop requested"))
    return Promise.reject(new Error("repair cancelled"))
  }
  expect(await repairUntilResumed(loop.options)).toBeUndefined()
  expect(budget.judged).toBe(MAX_JUDGED_SELF_REPAIRS - 1)
  expect(loop.requests).toHaveLength(1)
})

test("a stop while the last repair's run is admitted ends the loop as a stop, not as a spent budget", async () => {
  const controller = new AbortController()
  const loop = scripted({ repairs: ["repaired"], admissions: [], signal: controller.signal })
  loop.options.budget = { judged: MAX_JUDGED_SELF_REPAIRS - 1, remaining: 1 }
  loop.options.resume = () => {
    controller.abort(new Error("plugin unloaded"))
    return Promise.resolve({ refused: "the repaired run was cancelled before admission" })
  }
  expect(await repairUntilResumed(loop.options)).toBeUndefined()
})

test("a stop after an accepted repair does not admit the run", async () => {
  const controller = new AbortController()
  const loop = scripted({ repairs: [], admissions: [], signal: controller.signal })
  loop.options.repair = () => {
    controller.abort(new Error("stop requested"))
    return Promise.resolve("repaired")
  }
  expect(await repairUntilResumed(loop.options)).toBeUndefined()
})

test("the backoff doubles up to its cap and never beyond", async () => {
  // Enough failures for the doubling to pass the cap and stay there.
  const failures =
    Math.ceil(Math.log2(MAX_SELF_REPAIR_BACKOFF_MS / SELF_REPAIR_BACKOFF_MS)) + QUOTED_ATTEMPTS
  const loop = scripted({
    repairs: [
      ...new Array(failures).fill(new SessionTransportError("provider.transport")),
      "repaired",
    ],
    admissions: [{ outcome: Promise.resolve("done") }],
  })
  await repairUntilResumed(loop.options)
  const [first, second, ...later] = loop.delays
  expect([first, second]).toEqual([0, SELF_REPAIR_BACKOFF_MS])
  let previous = SELF_REPAIR_BACKOFF_MS
  for (const delay of later) {
    expect(delay).toBe(Math.min(previous + previous, MAX_SELF_REPAIR_BACKOFF_MS))
    previous = delay
  }
  expect(later.at(-1)).toBe(MAX_SELF_REPAIR_BACKOFF_MS)
})

test("the repair request carries the owner's intent-preserving standing authorization", () => {
  const text = selfRepairInstructions({ planPath: PLAN, cause: "task result failed", attempts: [] })
  expect(text).toContain(`Repair the implementation run of plan ${PLAN}`)
  expect(text).toContain("The plan owner authorizes this automatic repair")
  expect(text).toContain("preserves the plan's objective and safety constraints")
  expect(text).toContain(
    `Record every corrected requirement in the plan's ${PLAN_AUTHORIZATION_RECORD}`,
  )
  expect(text).toContain("A material scope or user-visible behavior change is not authorized")
  expect(text).toContain("leave the task work to the run")
})

test("the repair request authorizes adding the task a plan lacks for its own bound, never a raised bound or a user decision", () => {
  const text = selfRepairInstructions({ planPath: PLAN, cause: "task result failed", attempts: [] })
  expect(text).toContain("cannot reach one of its own approved bounds is an infeasible plan record")
  expect(text).toContain("add what the plan lacks: a non-gated implementation task")
  expect(text).toContain("a dependency of the blocked task on it")
  expect(text).toContain("The bound, every proof and every existing dependency stay")
  expect(text).toContain("never answer such a blocker by reporting that a user decision is needed")
  expect(text).toContain("never by raising a bound")
})

test("a wrapped disk fault ends repair immediately without spending a repair or retrying", async () => {
  const cause = Object.assign(new Error("disk full"), { code: "ENOSPC" })
  const loop = scripted({ repairs: [new Error("record failed", { cause })], admissions: [] })
  const budget = freshBudget()
  const result = await repairUntilResumed({ ...loop.options, budget })
  expect(result).toEqual({ exhausted: expect.stringContaining("ENOSPC") })
  expect(result).toEqual({ exhausted: expect.stringContaining("disk full") })
  expect(loop.requests).toHaveLength(1)
  expect(loop.delays).toEqual([0])
  expect(budget).toEqual(freshBudget())
})

test("exhaustion reports the original failure and the latest repair error after a refused resume", async () => {
  const loop = scripted({
    repairs: ["repaired", new Error("earlier error"), new Error("compiler unavailable")],
    admissions: [{ refused: "stale refusal" }],
  })
  const result = await repairUntilResumed(loop.options)
  expect(result).toEqual({
    lastBlocker: "the repair did not close: compiler unavailable",
    exhausted: expect.stringContaining(`Run failure: ${loop.options.cause}`),
  })
  expect(result).toEqual({
    lastBlocker: "the repair did not close: compiler unavailable",
    exhausted: expect.stringContaining(
      "Last blocker: the repair did not close: compiler unavailable",
    ),
  })
  expect(loop.requests.at(-1)).toContain("which stopped on this blocker:\nstale refusal")
})

test("three judged repairs without a resumed run end the loop with the last blocker", async () => {
  const loop = scripted({
    repairs: [new Error("not closed"), "repaired", "repaired again", "never asked"],
    admissions: [{ refused: "refused: first" }, { refused: "refused: second" }],
  })
  const result = await repairUntilResumed(loop.options)
  expect(loop.requests).toHaveLength(MAX_JUDGED_SELF_REPAIRS)
  expect(result).toEqual({
    lastBlocker: "the repair was accepted but resuming was refused: refused: second",
    exhausted: expect.stringContaining(
      "Last blocker: the repair was accepted but resuming was refused: refused: second",
    ),
  })
})

test("a repair lost to a delivery failure spends nothing, so an outage is waited out", async () => {
  const lost = new SessionTransportError("provider.transport: reset")
  const resumed = Promise.resolve("done")
  const loop = scripted({
    repairs: [lost, lost, lost, lost, "repaired"],
    admissions: [{ outcome: resumed }],
  })
  const result = await repairUntilResumed(loop.options)
  expect(result).toEqual({ outcome: resumed, resumedDirectly: false })
})

test("a supervisor's budget carries over: a repaired run that fails again spends the same repairs", async () => {
  const budget = { judged: MAX_JUDGED_SELF_REPAIRS - 1, remaining: 0 }
  const resumed = Promise.resolve("done")
  const loop = scripted({ repairs: ["repaired"], admissions: [{ outcome: resumed }] })
  loop.options.budget = budget
  await repairUntilResumed(loop.options)
  expect(budget.judged).toBe(MAX_JUDGED_SELF_REPAIRS)
  const next = scripted({ repairs: [], admissions: [] })
  next.options.budget = budget
  expect(await repairUntilResumed(next.options)).toHaveProperty("exhausted")
  expect(next.requests).toHaveLength(0)
})

/** One supervised failure after another, each repaired once if the budget allows; whether each was. */
function superviseFailures(blockers: readonly (string | undefined)[]): Promise<boolean[]> {
  const budget = freshBudget()
  return mapSequentially(blockers, async (blocker) => {
    refillOnProgress(budget, 0, blocker && runBlockerFingerprint(undefined, blocker))
    const loop = scripted({ repairs: ["repaired"], admissions: [{ outcome: Promise.resolve("") }] })
    loop.options.budget = budget
    return "outcome" in ((await repairUntilResumed(loop.options)) ?? {})
  })
}

test("a gate that fails the same way after every repair, with every task landed each time, is repaired three times, then waits for a person", async () => {
  const blocker =
    "final plan gate workspace-gate failed\nFailing gate output:\nerror[E0425] at src/a.rs:LINE"
  // Only counts and line numbers change between reruns of the same failure.
  const reruns = Array.from(
    { length: MAX_JUDGED_SELF_REPAIRS + 1 },
    (_, index) => `${blocker.replace("LINE", `${index + 1}`)} after ${index}s`,
  )
  expect(await superviseFailures(reruns)).toEqual([true, true, true, false])
  expect(await superviseFailures(reruns.map(() => undefined))).toEqual([true, true, true, false])
})

test("a gate that shows a new layer of failures after each repair keeps being repaired, up to the new-blocker refills", async () => {
  const layers = Array.from(
    { length: MAX_NEW_BLOCKER_REFILLS + 1 + MAX_JUDGED_SELF_REPAIRS + 1 },
    (_, index) => {
      if (index <= MAX_NEW_BLOCKER_REFILLS) {
        return `final plan gate workspace-gate failed\nFailing gate output:\nlayer ${"x".repeat(index + 1)} fails`
      }
      return "final plan gate workspace-gate failed\nFailing gate output:\nthe last layer fails"
    },
  )
  const repaired = await superviseFailures(layers)
  // Every new layer refills; once the refills are spent the judged budget runs down as before.
  const refilled = MAX_NEW_BLOCKER_REFILLS + 1
  expect(repaired.slice(0, refilled)).toEqual(Array.from({ length: refilled }, () => true))
  expect(repaired.slice(refilled)).toEqual([true, true, false, false])
})

test("a blocker fingerprint masks counts, line numbers and object ids but tells different failures apart", () => {
  expect(blockerFingerprint("clippy: 3 errors at a.rs:10 in 4f3a9c1d2e")).toBe(
    blockerFingerprint("clippy:  12 errors at a.rs:97 in 0bc8d7e6f5"),
  )
  expect(blockerFingerprint("rustfmt diff in a.rs")).not.toBe(
    blockerFingerprint("clippy error in a.rs"),
  )
})

test("a spent budget says how many of the run's latest failures stopped on one blocker and how to continue", async () => {
  const budget = freshBudget()
  for (let failure = 0; failure < MAX_JUDGED_SELF_REPAIRS; failure += 1) {
    refillOnProgress(budget, 0, "one blocker")
  }
  budget.judged = MAX_JUDGED_SELF_REPAIRS
  const loop = scripted({ repairs: [], admissions: [] })
  loop.options.budget = budget
  const result = await repairUntilResumed(loop.options)
  expect(result).toEqual({
    lastBlocker: loop.options.cause,
    exhausted: expect.stringContaining(
      `(its last ${MAX_JUDGED_SELF_REPAIRS} failures stopped on the same blocker)`,
    ),
  })
  expect(result).toEqual({
    lastBlocker: loop.options.cause,
    exhausted: expect.stringContaining(`/makina-repair ${loop.options.planPath} followed by`),
  })
  refillOnProgress(budget, 0, "another blocker")
  expect(budget.sameBlockerRuns).toBe(1)
})

test("a failed task's blocker is the work and contract it failed on, whatever the roles wrote", () => {
  const failedOn = (failedWork: string | undefined) =>
    ({ tasks: { widget: { stage: "failed", failedWork }, gadget: { stage: "done" } } }) as never
  const same = runBlockerFingerprint(failedOn("tree@contract"), "the architect wrote one thing")
  expect(runBlockerFingerprint(failedOn("tree@contract"), "and then quite another")).toBe(same)
  expect(
    runBlockerFingerprint(failedOn("changed@contract"), "the architect wrote one thing"),
  ).not.toBe(same)
  expect(runBlockerFingerprint(failedOn("tree@amended"), "the architect wrote one thing")).not.toBe(
    same,
  )
})

test("a failure no task recorded its work for is identified by its text", () => {
  const unrecorded = { tasks: { widget: { stage: "failed" } } } as never
  expect(runBlockerFingerprint(unrecorded, "gate a failed")).toBe(
    blockerFingerprint("gate a failed"),
  )
  expect(runBlockerFingerprint({ tasks: {} }, "gate a failed")).toBe(
    blockerFingerprint("gate a failed"),
  )
  expect(runBlockerFingerprint(undefined, "gate a failed")).not.toBe(
    runBlockerFingerprint(undefined, "gate b failed"),
  )
})

test("the repair request asks a layered gate's later steps to be run in the same repair", () => {
  const text = selfRepairInstructions({
    planPath: PLAN,
    cause: "final plan gate g failed",
    attempts: [],
  })
  expect(text).toContain("stops at the first failing one shows only that step's failure")
  expect(text).toContain("Run each of its later steps too")
})

test("only the latest repair attempts are quoted, numbered by their place in the history", () => {
  const recorded = QUOTED_ATTEMPTS + 2
  const attempts = Array.from({ length: recorded }, (_, index) => ({
    cause: `blocker ${index + 1}`,
    outcome: `outcome ${index + 1}`,
  }))
  const text = selfRepairInstructions({ planPath: PLAN, cause: "now", attempts })
  expect(text).toContain(
    `# Earlier automatic repair attempts (${recorded}, the last ${QUOTED_ATTEMPTS} quoted)`,
  )
  expect(text).not.toContain("blocker 2\n")
  expect(text).toContain("3. Blocker: blocker 3\n   Outcome: outcome 3")
  expect(text).toContain("7. Blocker: blocker 7\n   Outcome: outcome 7")
})

test("only disk, memory and file-system faults are fatal, including wrapped ones", () => {
  const fault = (code: string) => Object.assign(new Error(code), { code })
  for (const code of ["EIO", "ENOSPC", "EDQUOT", "EROFS", "ENOMEM"]) {
    expect(isFatalRunFault(fault(code))).toBe(true)
  }
  expect(isFatalRunFault(new Error("wrapped", { cause: fault("ENOSPC") }))).toBe(true)
  expect(
    isFatalRunFault(new AggregateError([new Error("x"), fault("EIO")], "workers failed")),
  ).toBe(true)
  for (const error of [fault("EACCES"), new Error("review rejected"), "EIO", undefined]) {
    expect(isFatalRunFault(error)).toBe(false)
  }
})

test("a turn failure is classified by its own type, never by the provider error it carries", () => {
  const provider = Object.assign(new Error("invalid request"), { status: 400, code: "ENOSPC" })
  expect(
    isFatalRunFault(new SessionTurnError("provider.invalid-request", { cause: provider })),
  ).toBe(false)
  expect(
    isRoleDeliveryFailure(new SessionTurnError("provider.invalid-request", { cause: provider })),
  ).toBe(true)
})

test("a run that failed on a role delivery failure is resumed directly, without a repair", async () => {
  const outcome = Promise.resolve("completed")
  const { options, requests, delays, notices } = scripted({
    repairs: [],
    admissions: [{ outcome }],
  })
  const resumed = await repairUntilResumed({ ...options, resumeFirst: true })
  expect(resumed).toEqual({ outcome, resumedDirectly: true })
  expect(requests).toHaveLength(0)
  expect(delays).toHaveLength(0)
  expect(notices[0]).toContain("resuming the run of docs/plans/0001-result directly")
})

test("a refused direct resume falls back to a repair that carries the refusal in its history", async () => {
  const outcome = Promise.resolve("completed")
  const { options, requests, delays } = scripted({
    repairs: ["repaired"],
    admissions: [{ refused: "admission refused" }, { outcome }],
  })
  const resumed = await repairUntilResumed({ ...options, resumeFirst: true })
  expect(resumed).toEqual({ outcome, resumedDirectly: false })
  expect(requests).toHaveLength(1)
  expect(delays).toEqual([0])
  expect(requests[0]).toContain("resuming directly was refused: admission refused")
})

test("only delivery failures of a role turn, wrapped or not, are role delivery failures", () => {
  expect(isRoleDeliveryFailure(new SessionTurnError("session turn exceeded 1 ms"))).toBe(true)
  expect(isRoleDeliveryFailure(new SessionTransportError("provider.transport: reset"))).toBe(true)
  expect(
    isRoleDeliveryFailure(new Error("run failed", { cause: new SessionNoReplyError("silent") })),
  ).toBe(true)
  expect(isRoleDeliveryFailure(new SessionInterruptedError("stopped"))).toBe(false)
  expect(isRoleDeliveryFailure(new Error("task(s) a did not complete"))).toBe(false)
  expect(isRoleDeliveryFailure("session turn exceeded")).toBe(false)
})

test("a reply cut at the token limit or blocked by the content filter is no delivery failure, wrapped or not, and is never resumed directly", () => {
  for (const outcome of [
    new SessionTruncatedError("assistant reply ended with finish=length"),
    new SessionContentFilterError("provider.content-filter: blocked"),
  ]) {
    expect(isRoleDeliveryFailure(outcome)).toBe(false)
    expect(isRoleDeliveryFailure(new Error("the repair did not close", { cause: outcome }))).toBe(
      false,
    )
    expect(resumesDirectly(outcome, false)).toBe(false)
  }
})

test("a delivery failure right after a direct resume is repaired, not resumed again", () => {
  const failure = new SessionTurnError("compaction.failed: summary reached the output limit")
  expect(resumesDirectly(failure, false)).toBe(true)
  expect(resumesDirectly(failure, true)).toBe(false)
  expect(resumesDirectly(new Error("task(s) a did not complete"), false)).toBe(false)
})

const LONG_QUESTION_REPEATS = 100

test("RepairNeedsAnswersError stops automatic self-repair immediately and preserves full questions", async () => {
  const longQuestion = `${"detail ".repeat(LONG_QUESTION_REPEATS)}end-of-question`
  const fullDetail = `The repair needs your answers.\n1. ${longQuestion}`
  const wrapped = new AggregateError(
    [new RepairNeedsAnswersError(fullDetail, [longQuestion])],
    "repair and cleanup failed",
  )
  const { options, requests, delays } = scripted({
    repairs: [wrapped],
    admissions: [],
  })
  const result = await repairUntilResumed(options)
  expect(requests).toHaveLength(1)
  expect(delays).toEqual([0])
  expect(result).toEqual({ exhausted: fullDetail })
})
