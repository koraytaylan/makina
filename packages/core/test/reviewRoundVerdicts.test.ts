import { afterEach, describe, expect, test } from "bun:test"
import { validCheckpoint } from "../src/checkpointValidate.ts"
import { parseFactoryConfig } from "../src/config.ts"
import type { TaskRunContext } from "../src/factoryTypes.ts"
import { deliveredVerdicts, reusableVerdict, roundInputsKey } from "../src/taskReviewRound.ts"
import type { Verdict } from "../src/types.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { removeFixtures } from "./execution.ts"
import { input } from "./promptsFixture.ts"
import { fixture, recoveryDirectories } from "./recoverFixture.ts"

afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

function contextWith(tstate: Record<string, unknown>): TaskRunContext {
  return {
    ...input,
    deps: { ...input, config: parseFactoryConfig("") },
    checkpoint: baseCheckpoint(input.worktree),
    gatesOutput: "proof",
    tstate,
  } as unknown as TaskRunContext
}

const INPUTS = {
  diff: "+a",
  context: contextWith({}),
  ledger: undefined,
  provenance: "# Host review provenance\nSnapshot: a",
  changesOnly: false,
  crossCutting: true,
}

const SCOPE = "S1"

function keyFor(round: Parameters<typeof roundInputsKey>[0]) {
  return roundInputsKey(round, [], "tree")
}

describe("the verdicts a review round delivered", () => {
  test("the same inputs reuse the delivered verdicts, and a new key starts a new round", () => {
    const tstate: Record<string, unknown> = {}
    const context = contextWith(tstate)
    const key = keyFor(INPUTS)
    const first = deliveredVerdicts(context, key)
    first.S1 = { verdict: "ACCEPT", findings: [] }
    expect(deliveredVerdicts(context, key).S1).toEqual({ verdict: "ACCEPT", findings: [] })
    expect(deliveredVerdicts(context, keyFor({ ...INPUTS, diff: "+b" }))).toEqual({})
  })

  test("a delivered verdict is reused with its reviewer's word, and one saved without the word is judged again", () => {
    const rejected: Verdict = { verdict: "REJECT", findings: [], resolved: ["L1"] }
    expect(reusableVerdict({ [SCOPE]: { ...rejected } }, SCOPE)).toEqual(rejected)
    // A checkpoint saved before the word was kept: nothing says its reviewer accepted.
    expect(reusableVerdict({ [SCOPE]: { findings: [] } }, SCOPE)).toBeUndefined()
    expect(reusableVerdict({}, SCOPE)).toBeUndefined()
  })

  test("a saved scope only counts for the same contract, evidence, tree and ranges", () => {
    const context = contextWith({})
    const round = { ...INPUTS, context }
    expect(() => keyFor({ ...round, context: { ...context, gatesOutput: "" } })).toThrow(
      "requires host task gate evidence",
    )
    const key = keyFor(round)
    const saved = deliveredVerdicts(context, key)
    saved.S1 = { verdict: "ACCEPT", findings: [] }
    expect(roundInputsKey(round, [{ id: SCOPE, material: [], ranges: [] }], "tree")).not.toBe(key)
    expect(roundInputsKey(round, [], "changed-tree")).not.toBe(key)
    expect(keyFor({ ...round, context: { ...context, gatesOutput: "new proof" } })).not.toBe(key)
    expect(keyFor({ ...round, context: { ...context, contractDrift: "changed" } })).not.toBe(key)
    expect(
      keyFor({
        ...round,
        context: { ...context, task: { ...context.task, doneWhen: "new requirement" } },
      }),
    ).not.toBe(key)
    context.deps.config.gates.push({ name: "new", command: "true", scope: "task" })
    expect(keyFor(round)).not.toBe(key)
    context.deps.config.gates.pop()
    expect(keyFor(round)).toBe(key)
    context.checkpoint.planApproved = "amended"
    expect(deliveredVerdicts(context, keyFor(round))).toEqual({})
  })

  test("the key changes with the material a reviewer is shown, and only with it", () => {
    expect(keyFor(INPUTS)).toBe(keyFor({ ...INPUTS }))
    expect(keyFor(INPUTS)).not.toBe(
      keyFor({ ...INPUTS, ledger: { entries: [{ title: "an open class" }] } }),
    )
    expect(keyFor(INPUTS)).not.toBe(keyFor({ ...INPUTS, crossCutting: false }))
    expect(keyFor(INPUTS)).not.toBe(keyFor({ ...INPUTS, changesOnly: true }))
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
