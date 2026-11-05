import { expect, test } from "bun:test"
import { boundedProgress } from "../src/taskAction.ts"
import { MAX_TASK_EVIDENCE_CHARACTERS, type TaskProgress } from "../src/taskOrchestratorTypes.ts"

/** Text past the evidence bound, with the ends a reader needs. */
const LONG_TEXT = `start ${"x".repeat(MAX_TASK_EVIDENCE_CHARACTERS * 2)} newest failure`

test("a task result keeps its stage and bounds its evidence, keeping both ends", () => {
  const bounded = boundedProgress({ stage: "architect", done: false, evidence: LONG_TEXT })
  expect(bounded.stage).toBe("architect")
  expect(bounded.done).toBe(false)
  expect(bounded.evidence.length).toBeLessThanOrEqual(MAX_TASK_EVIDENCE_CHARACTERS)
  expect(bounded.evidence.startsWith("start ")).toBe(true)
  expect(bounded.evidence.endsWith("newest failure")).toBe(true)
})

test("a terminal outcome's detail is bounded too, its verdict unchanged, and short progress is untouched", () => {
  const terminal = boundedProgress({
    stage: "done",
    done: true,
    evidence: "landed",
    outcome: { ok: true, detail: LONG_TEXT },
  })
  expect(terminal.outcome?.ok).toBe(true)
  expect(terminal.outcome?.detail.length).toBeLessThanOrEqual(MAX_TASK_EVIDENCE_CHARACTERS)
  const short: TaskProgress = { stage: "develop", done: false, evidence: "short" }
  expect(boundedProgress(short)).toEqual(short)
})
