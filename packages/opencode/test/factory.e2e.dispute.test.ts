/** A review rejection its architect disputes: the one fresh review it buys, and its bound. */
import { expect, test } from "bun:test"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { completeReport, failedReport } from "@makina/core/test/developerReport.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import type { FakeApi } from "./factoryE2eFakeApi.ts"
import type { Script } from "./factoryE2eFakeSession.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { blockTask0101 } from "./factoryE2eProtectedHelpers.ts"
import { devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

const TASK = "add-math-functions"
const REJECTION = verdictReply("REJECT", [{ title: "the proof is weaker than the contract" }])
const blocked = blockTask0101(() => failedReport("A structural blocker", ["Tried"], ["It fails"]))
/** The rejected round and the one fresh round its dispute buys. */
const DISPUTED_REVIEWS = 2

/** Sessions created whose title starts with `role`. */
function sessionsOf(api: FakeApi, role: string): number {
  return api.created.filter((entry) => String(entry.title).startsWith(`${role}: 0101-`)).length
}

/** The task's saved checkpoint in `root`. */
async function savedTask(root: string) {
  return (await loadCheckpoint(root, PLAN_SLUG))?.tasks[TASK]
}

const RULING = "The record already authorizes the work; the finding misreads it."

test(
  "an architect standing by the rejected work is put to a plan amendment, and when the contract stands the work gets one fresh review told of the ruling",
  async () => {
    let reviews = 0
    let amendments = 0
    const h = await harness("rejected-work-disputed", "true", {
      develop: blocked,
      takeover: ({ prompt, ordinal }) => {
        if (ordinal === 1) {
          return devWork(prompt)
        }
        return completeReport("Nothing needed changing.")
      },
      review: ({ prompt }) => {
        if (!prompt.includes("# Task 0101-")) {
          return verdictReply("ACCEPT")
        }
        reviews += 1
        if (reviews === 1) {
          return REJECTION
        }
        expect(prompt).toContain("These findings are disputed.")
        expect(prompt).toContain(RULING)
        expect(prompt).toContain("- L1: [major] the proof is weaker than the contract")
        return verdictReply("ACCEPT")
      },
      amendment: ({ prompt }) => {
        amendments += 1
        expect(prompt).toContain("exactly the work independent review rejected")
        expect(prompt).toContain("the proof is weaker than the contract")
        return RULING
      },
    })
    expect(await h.run()).toStartWith("completed:")
    expect(reviews).toBe(DISPUTED_REVIEWS)
    expect(amendments).toBe(1)
    expect(sessionsOf(h.api, "Architect")).toBe(1)
    expect((await savedTask(h.root))?.reviewDispute).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test.each([
  ["rejected again", "rejected-work-resubmitted", REJECTION],
  // The fresh reviewers keep the disputed finding by rejecting without retiring or restating it.
  ["rejected again without a restated finding", "rejected-work-kept-open", verdictReply("REJECT")],
])(
  "work %s after its dispute fails the task without another amendment architect",
  async (_case, name, again) => {
    let reviews = 0
    let amendments = 0
    const script: Script = {
      develop: blocked,
      takeover: ({ prompt, ordinal }) => {
        if (ordinal === 1) {
          return devWork(prompt)
        }
        return completeReport("Nothing needed changing.")
      },
      review: () => {
        reviews += 1
        if (reviews === 1) {
          return REJECTION
        }
        return again
      },
      amendment: () => {
        amendments += 1
        return RULING
      },
    }
    const h = await harness(name, "true", script)
    expect(await h.run()).toStartWith("failed:")
    const task = await savedTask(h.root)
    expect(task?.stage).toBe("failed")
    expect(task?.failureReason).toContain(
      "Review rejected again the work its architect stands by, after a plan amendment architect left the approved record unchanged",
    )
    expect(task?.failureReason).toContain("when the work is defective, the contract is not.")
    expect(reviews).toBe(DISPUTED_REVIEWS)
    expect(amendments).toBe(1)
    expect(sessionsOf(h.api, "Architect")).toBe(1)
    expect(h.api.interrupted).toHaveLength(h.api.created.length)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
