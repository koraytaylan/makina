import { afterEach, describe, expect, test } from "bun:test"
import { validCheckpoint } from "../src/checkpointValidate.ts"
import type { TaskRunContext } from "../src/factoryTypes.ts"
import { deliveredVerdicts, reusableVerdict, roundInputsKey } from "../src/taskReviewRound.ts"
import type { Verdict } from "../src/types.ts"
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
    first.S1 = { verdict: "ACCEPT", findings: [] }
    expect(deliveredVerdicts(context, key).S1).toEqual({ verdict: "ACCEPT", findings: [] })
    expect(deliveredVerdicts(context, roundInputsKey({ ...INPUTS, diff: "+b" }))).toEqual({})
  })

  test("a delivered verdict is reused with its reviewer's word, and one saved without the word is judged again", () => {
    const rejected: Verdict = { verdict: "REJECT", findings: [], resolved: ["L1"] }
    expect(reusableVerdict({ [SCOPE]: { ...rejected } }, SCOPE)).toEqual(rejected)
    // A checkpoint saved before the word was kept: nothing says its reviewer accepted.
    expect(reusableVerdict({ [SCOPE]: { findings: [] } }, SCOPE)).toBeUndefined()
    expect(reusableVerdict({}, SCOPE)).toBeUndefined()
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

  test("a stored verdict keeps its reviewer's word, ACCEPT or REJECT and nothing else", async () => {
    const h = await fixture()
    const stored = (verdict: unknown) => {
      const checkpoint = structuredClone(h.checkpoint)
      checkpoint.tasks = {
        t: {
          stage: "review",
          worktree: "/tmp/task",
          branch: "makina/0004-recovery/task",
          transientRetries: 0,
          gateAttempts: 0,
          reviewAttempts: 1,
          mergeAttempts: 0,
          reviewRound: { key: "k", verdicts: { [SCOPE]: { verdict, findings: [] } } },
        },
      } as unknown as typeof checkpoint.tasks
      return validCheckpoint(checkpoint, "0004-recovery")
    }
    expect(stored("ACCEPT")).toBe(true)
    expect(stored("REJECT")).toBe(true)
    expect(stored("MAYBE")).toBe(false)
    expect(stored(true)).toBe(false)
  })
})
