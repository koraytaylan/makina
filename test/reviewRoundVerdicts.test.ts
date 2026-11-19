import { afterEach, describe, expect, test } from "bun:test"
import { validCheckpoint } from "../src/checkpointValidate.ts"
import type { TaskRunContext } from "../src/factoryTypes.ts"
import { deliveredVerdicts, roundInputsKey } from "../src/taskReviewRound.ts"
import { removeFixtures } from "./execution.ts"
import { fixture, recoveryDirectories } from "./recoverFixture.ts"

afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

function contextWith(tstate: Record<string, unknown>): TaskRunContext {
  return { tstate } as unknown as TaskRunContext
}

const INPUTS = {
  diff: "+a",
  instructions: "",
  ledger: undefined,
  provenance: "# Host review provenance\nSnapshot: a",
  changesOnly: false,
  crossCutting: true,
}

const SCOPE = "S1"

describe("the verdicts a review round delivered", () => {
  test("the same inputs reuse the delivered verdicts, and a new key starts a new round", () => {
    const tstate: Record<string, unknown> = {}
    const context = contextWith(tstate)
    const key = roundInputsKey(INPUTS)
    const first = deliveredVerdicts(context, key)
    first.S1 = { findings: [] }
    expect(deliveredVerdicts(context, key).S1).toEqual({ findings: [] })
    expect(deliveredVerdicts(context, roundInputsKey({ ...INPUTS, diff: "+b" }))).toEqual({})
  })

  test("the key changes with the material a reviewer is shown, and only with it", () => {
    expect(roundInputsKey(INPUTS)).toBe(roundInputsKey({ ...INPUTS }))
    expect(roundInputsKey(INPUTS)).not.toBe(
      roundInputsKey({ ...INPUTS, ledger: { entries: [{ title: "an open class" }] } }),
    )
    expect(roundInputsKey(INPUTS)).not.toBe(roundInputsKey({ ...INPUTS, crossCutting: false }))
    expect(roundInputsKey(INPUTS)).not.toBe(roundInputsKey({ ...INPUTS, changesOnly: true }))
  })
})

describe("the checkpoint's stored review round", () => {
  test("a well-formed stored round validates, a malformed one does not", async () => {
    const h = await fixture()
    const task = {
      stage: "review",
      worktree: "/tmp/task",
      branch: "makina/0004-recovery/task",
      transientRetries: 0,
      gateAttempts: 0,
      reviewAttempts: 1,
      mergeAttempts: 0,
    }
    const valid = structuredClone(h.checkpoint)
    valid.tasks = {
      t: {
        ...task,
        reviewRound: { key: "k", verdicts: { [SCOPE]: { findings: [], resolved: ["L1"] } } },
      },
    } as unknown as typeof valid.tasks
    expect(validCheckpoint(valid, "0004-recovery")).toBe(true)
    const malformed = structuredClone(valid)
    malformed.tasks.t.reviewRound = {
      key: "k",
      verdicts: { [SCOPE]: { findings: "none" } },
    } as never
    expect(validCheckpoint(malformed, "0004-recovery")).toBe(false)
  })
})
