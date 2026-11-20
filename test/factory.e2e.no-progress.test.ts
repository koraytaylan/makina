import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { loadCheckpoint, taskWorktreePath } from "../src/checkpoint.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { commitAll } from "../src/gitTree.ts"
import { REVIEW_CORRECTION_LEAD } from "../src/prompts.ts"
import { CONTRACT_CHANGED_NOTE } from "../src/taskReviewLedger.ts"
import { completeReport, failedReport, planBlockerReport } from "./developerReport.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import type { FakeApi } from "./factoryE2eFakeApi.ts"
import type { Script } from "./factoryE2eFakeSession.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  blockTask0101,
  criterionFileOf,
  recordAmendmentAuthorization,
  seedOwnerAuthorization,
} from "./factoryE2eProtectedHelpers.ts"
import { ACCEPT, checkoutOf, devWork, verdictReply } from "./factoryE2eScripts.ts"
import { pollUntil } from "./timing.ts"

registerFactoryE2eHooks()

const TASK = "add-math-functions"
const STALLED = "No further architect was started"
const INTERRUPT_WAIT = { attempts: 200, intervalMs: 5 }
const REJECTION = verdictReply("REJECT", [{ title: "the proof is weaker than the contract" }])
const blocked = blockTask0101(() => failedReport("A structural blocker", ["Tried"], ["It fails"]))

/** Sessions created whose title starts with `role`. */
function sessionsOf(api: FakeApi, role: string): number {
  return api.created.filter((entry) => String(entry.title).startsWith(`${role}: 0101-`)).length
}

/** The task's saved checkpoint in `root`. */
async function savedTask(root: string) {
  return (await loadCheckpoint(root, PLAN_SLUG))?.tasks[TASK]
}

test(
  "a live architect fixes its own review rejection in the same session",
  async () => {
    let reviews = 0
    const h = await harness("live-review-correction", "true", {
      develop: blocked,
      takeover: async ({ prompt, ordinal }) => {
        if (ordinal === 1) {
          return devWork(prompt)
        }
        expect(prompt).toContain(REVIEW_CORRECTION_LEAD)
        expect(prompt).toContain("the proof is weaker than the contract")
        await writeFile(join(checkoutOf(prompt), "corrected"), "the finding is closed\n")
        return completeReport("Closed the finding.")
      },
      review: ({ prompt }) => {
        if (!prompt.includes("# Task 0101-")) {
          return verdictReply("ACCEPT")
        }
        reviews += 1
        if (reviews === 1) {
          return REJECTION
        }
        expect(prompt).not.toContain(CONTRACT_CHANGED_NOTE.trim())
        return verdictReply("ACCEPT")
      },
    })
    expect(await h.run()).toStartWith("completed:")
    expect(sessionsOf(h.api, "Architect")).toBe(1)
    expect(reviews).toBe(2)
    expect(h.api.prompts.some((text) => text.includes("report back to"))).toBe(false)
    expect((await savedTask(h.root))?.architectCorrections).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an architect standing by the rejected work is put to a plan amendment, and fails without gates, review or another architect when the contract stands",
  async () => {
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
        return REJECTION
      },
      amendment: ({ prompt }) => {
        amendments += 1
        expect(prompt).toContain("exactly the work independent review rejected")
        expect(prompt).toContain("the proof is weaker than the contract")
        return "The contract already permits a solution; the work is defective."
      },
    }
    const h = await harness("rejected-work-resubmitted", "true", script)
    expect(await h.run()).toStartWith("failed:")
    const task = await savedTask(h.root)
    expect(task?.stage).toBe("failed")
    expect(task?.failureReason).toContain(
      "Plan amendment not applied: the architect made no authorized plan-record change",
    )
    expect(task?.failureReason).toContain("when the work is defective, the contract is not.")
    expect(reviews).toBe(1)
    expect(amendments).toBe(1)
    expect(sessionsOf(h.api, "Architect")).toBe(1)
    expect(h.api.interrupted).toHaveLength(h.api.created.length)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an amendment that corrects the criterion the review enforced lets the same work pass a fresh review that is told the contract moved under its ledger",
  async () => {
    let reviews = 0
    const h = await harness("rejected-work-amended", "true", {
      develop: blocked,
      takeover: ({ prompt, ordinal }) => {
        if (ordinal === 1) {
          return devWork(prompt)
        }
        return completeReport("The work already meets everything a check can prove.")
      },
      review: ({ prompt }) => {
        if (!prompt.includes("# Task 0101-")) {
          return verdictReply("ACCEPT")
        }
        reviews += 1
        if (reviews === 1) {
          return REJECTION
        }
        expect(prompt).toContain("Amended criterion.")
        expect(prompt).toContain("- L1: [major] the proof is weaker than the contract")
        expect(prompt).toContain(CONTRACT_CHANGED_NOTE.trim())
        return verdictReply("ACCEPT")
      },
      amendment: async ({ prompt }) => {
        expect(prompt).toContain("stands by work independent review rejected")
        const criterion = criterionFileOf(prompt)
        await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmended criterion.\n`)
        await recordAmendmentAuthorization(prompt)
        return "Dropped the requirement no approved check can prove and recorded why."
      },
    })
    await seedOwnerAuthorization(h.root)
    expect(await h.run()).toStartWith("completed:")
    expect(reviews).toBe(2)
    expect((await savedTask(h.root))?.amendmentAttempts).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an architect that reports failure and changed nothing fails the task without another architect",
  async () => {
    const h = await harness("architect-changed-nothing", "true", {
      develop: blocked,
      takeover: () => failedReport("I found nothing to change", ["Read it"], ["Unclear"]),
      review: ACCEPT,
    })
    expect(await h.run()).toStartWith("failed:")
    const task = await savedTask(h.root)
    expect(task?.failureReason).toContain(STALLED)
    expect(task?.failureReason).toContain("I found nothing to change")
    expect(task?.architectCorrections ?? 0).toBe(0)
    expect(sessionsOf(h.api, "Architect")).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an architect's plan blocker that changed nothing still reaches its amendment, whose contract supersedes the rejection",
  async () => {
    let reviews = 0
    const h = await harness("amendment-supersedes-rejection", "true", {
      develop: blocked,
      takeover: ({ prompt, ordinal }) => {
        if (ordinal === 1) {
          return devWork(prompt)
        }
        if (ordinal === 2) {
          return planBlockerReport("The approved criterion is wrong", ["Measured"], ["bound"])
        }
        return completeReport("The amended contract already holds.")
      },
      amendment: async ({ prompt }) => {
        const criterion = criterionFileOf(prompt)
        await writeFile(
          criterion,
          (await readFile(criterion, "utf8")).replace(
            "- **Done when:**",
            "- **Done when:** the corrected criterion holds, and",
          ),
        )
        await recordAmendmentAuthorization(prompt)
        return "Amended the criterion."
      },
      review: ({ prompt }) => {
        if (!prompt.includes("# Task 0101-")) {
          return verdictReply("ACCEPT")
        }
        reviews += 1
        if (reviews === 1) {
          return REJECTION
        }
        return verdictReply("ACCEPT")
      },
    })
    await seedOwnerAuthorization(h.root)
    expect(await h.run()).toStartWith("completed:")
    expect(reviews).toBe(2)
    expect((await savedTask(h.root))?.amendmentAttempts).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a retry of a failed task stays with the architect and keeps the rejected work rejected",
  async () => {
    let develops = 0
    let reviews = 0
    const h = await harness("retry-keeps-takeover", "true", {
      develop: (input) => {
        develops += 1
        return blocked(input)
      },
      takeover: ({ prompt, ordinal }) => {
        if (ordinal === 1) {
          return devWork(prompt)
        }
        return completeReport("Nothing needed changing.")
      },
      review: () => {
        reviews += 1
        return REJECTION
      },
    })
    expect(await h.run()).toStartWith("failed:")
    const developsBeforeRetry = develops
    expect(await h.run()).toStartWith("failed:")
    expect(develops).toBe(developsBeforeRetry)
    expect(reviews).toBe(1)
    expect(h.logs).toContainEqual(expect.stringContaining("retrying with a fresh budget"))
    expect((await savedTask(h.root))?.architectTakenOver).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a branch carrying an unapproved contract change goes to a warned architect and a warned reviewer, never a developer",
  async () => {
    const warning = "# Unapproved contract change on this branch"
    const h = await harness("contract-drift", "true", {
      develop: async ({ prompt }) => {
        if (!prompt.includes("# Task 0101-")) {
          return devWork(prompt)
        }
        const interrupted = h.api.interrupted.length
        await requestStop(h.root, PLAN_SLUG, "dashboard")
        await pollUntil(() => h.api.interrupted.length > interrupted, INTERRUPT_WAIT)
        return prompt
      },
      takeover: ({ prompt }) => {
        expect(prompt).toContain(warning)
        expect(prompt).toContain("relax the bound (changed: src/weakened.ts)")
        return devWork(prompt)
      },
      review: ({ prompt }) => {
        if (prompt.includes("# Task 0101-")) {
          expect(prompt).toContain(warning)
        }
        return verdictReply("ACCEPT")
      },
    })
    await seedOwnerAuthorization(h.root)
    expect(await h.run()).toStartWith("stopped safely:")
    const checkout = taskWorktreePath(h.root, PLAN_SLUG, TASK)
    const authorization = join(checkout, PLAN_RECORD_PATH, "AUTHORIZATION.md")
    await mkdir(dirname(join(checkout, "src/weakened.ts")), { recursive: true })
    await writeFile(join(checkout, "src/weakened.ts"), "export const BOUND = 1\n")
    await writeFile(authorization, "# A correction nobody approved\n")
    await commitAll(checkout, "relax the bound", { withoutHooks: true })
    const developers = () => sessionsOf(h.api, "Developer")
    const developersBefore = developers()
    expect(await h.run()).toStartWith("completed:")
    expect(developers()).toBe(developersBefore)
    expect((await savedTask(h.root))?.architectTakenOver).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
