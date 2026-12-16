import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "@makina/core/git.ts"
import { branchHead } from "@makina/core/gitRepository.ts"
import { redactUrlCredentials } from "@makina/core/remoteRepository.ts"
import { mergeOnForge } from "@makina/core/test/deliveryFixtures.ts"
import { URL_CREDENTIALS } from "@makina/core/test/gitRemoteFixtures.ts"
import { DELIVERY_TOKEN } from "./factoryDeliveryE2e.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { verdictReply } from "./factoryE2eScripts.ts"
import {
  ANSWER_FILE,
  acceptingReviewer,
  answeringArchitect,
  checkoutStatus,
  FEEDBACK_BRANCH,
  FEEDBACK_SLUG,
  type FeedbackHarness,
  feedbackHarness,
  REVIEWER,
  remoteHead,
  requestFixture,
} from "./factoryFeedbackE2e.ts"

registerFactoryE2eHooks()

const REVIEW_ID = /^review:/u

/** A delivered harness with changes requested; the delivered head and the cursor before the round. */
async function changesRequested(h: FeedbackHarness): Promise<{ head: string; cursor?: string }> {
  await h.runWithToken()
  h.github.submitReview(1, { author: REVIEWER, state: "CHANGES_REQUESTED", body: "Rename it" })
  const saved = await h.saved()
  return {
    head: await branchHead(h.root, FEEDBACK_BRANCH),
    cursor: saved?.delivery?.feedbackCursor,
  }
}

/**
 * What a round without an accepted answer left: the run's phase and delivery record, where the plan
 * branch and the remote are, whether the checkout is clean, and the comments makina posted.
 */
async function roundLeftovers(h: FeedbackHarness) {
  const saved = await h.saved()
  return {
    phase: saved?.phase,
    stopReason: saved?.stopReason ?? "",
    head: saved?.delivery?.head,
    rounds: saved?.delivery?.rounds,
    cursor: saved?.delivery?.feedbackCursor,
    round: saved?.delivery?.round,
    planBranch: await branchHead(h.root, FEEDBACK_BRANCH),
    remote: await remoteHead(h),
    status: await checkoutStatus(h),
    comments: h.postedComments(),
  }
}

/**
 * What every round without an accepted answer must leave: the run stopped with the round counted
 * and the cursor unmoved, the plan branch and the remote at the delivered head, a clean checkout,
 * and one comment naming `reason`.
 */
function unanswered(before: { head: string; cursor?: string }, reason: string) {
  return {
    phase: "stopped" as const,
    stopReason: expect.stringContaining(reason),
    head: before.head,
    rounds: 1,
    cursor: before.cursor,
    round: undefined,
    planBranch: before.head,
    remote: before.head,
    status: "",
    comments: [expect.stringMatching(new RegExp(`could not be answered[^]*${reason}`, "u"))],
  }
}

test(
  "an answer independent review rejects twice is discarded: the run stops, the round counts, the feedback stays unanswered",
  async () => {
    const h = await feedbackHarness("feedback-rejected", (roles, checkout) => ({
      integrationFix: answeringArchitect(checkout, roles),
      integration: ({ prompt }) => {
        roles.reviewers.push(prompt)
        return verdictReply("REJECT", [{ title: "The rename breaks callers", severity: "major" }])
      },
    }))
    try {
      const before = await changesRequested(h)
      const report = await h.runWithToken()
      expect(report).toStartWith("stopped safely in feedback round 1 of 5; reason: ")
      expect(report).toContain("produced no accepted answer")
      expect(h.roles.architects).toHaveLength(2)
      expect(h.roles.architects[0]).not.toContain("The rename breaks callers")
      expect(h.roles.architects[1]).toContain("The rename breaks callers")
      expect(await roundLeftovers(h)).toEqual(unanswered(before, "The rename breaks callers"))
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an architect that changes nothing is refused unreviewed, and a resumed plan rests in review with the same feedback still unanswered",
  async () => {
    const h = await feedbackHarness("feedback-no-change", (roles) => ({
      integrationFix: ({ prompt }) => {
        roles.architects.push(prompt)
        return "Nothing to change."
      },
      integration: acceptingReviewer(roles),
    }))
    try {
      const before = await changesRequested(h)
      expect(await h.runWithToken()).toContain("produced no accepted answer")
      expect(h.roles.reviewers).toHaveLength(0)
      expect(await roundLeftovers(h)).toEqual(unanswered(before, "changed nothing"))
      // A person resumes: it enters the feedback round directly rather than re-delivering, and finds the same feedback.
      const resumed = await h.runWithToken()
      expect(resumed, h.logs.join("\n")).toStartWith("stopped safely in feedback round 2 of 5")
      expect(h.roles.architects.at(-1)).toContain("Rename it")
      const saved = await h.saved()
      expect(saved?.phase).toBe("stopped")
      expect(saved?.delivery).toMatchObject({
        head: before.head,
        rounds: 2,
        feedbackStopped: true,
      })
      expect(saved?.delivery?.feedbackCursor).toBe(before.cursor)
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a reviewer that never gives a verdict discards the answer like a rejection",
  async () => {
    const h = await feedbackHarness("feedback-no-verdict", (roles, checkout) => ({
      integrationFix: answeringArchitect(checkout, roles),
      integration: ({ prompt }) => {
        roles.reviewers.push(prompt)
        return "I looked at it."
      },
    }))
    try {
      const before = await changesRequested(h)
      expect(await h.runWithToken()).toContain("produced no accepted answer")
      expect(await roundLeftovers(h)).toEqual(unanswered(before, "verdict"))
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an accepted answer the final plan gates refuse is kept unpushed, and a resume gates it again and pushes it",
  async () => {
    const h = await feedbackHarness("feedback-gates")
    try {
      const before = await changesRequested(h)
      h.config.gateCorrections = 0
      h.config.gates.push({ name: "no-answer", command: `test ! -e ${ANSWER_FILE}` })
      const report = await h.runWithToken()
      expect(report, h.logs.join("\n")).toStartWith(
        "stopped safely in feedback round 1 of 5; reason: the final plan gates did not pass",
      )
      const accepted = await branchHead(h.root, FEEDBACK_BRANCH)
      expect(accepted).not.toBe(before.head)
      expect(await remoteHead(h)).toBe(before.head)
      const saved = await h.saved()
      expect(saved?.phase).toBe("stopped")
      expect(saved?.delivery).toMatchObject({ head: before.head, rounds: 0 })
      expect(saved?.delivery?.round).toEqual({
        cursor: expect.any(String),
        boundary: [expect.stringMatching(REVIEW_ID)],
        kept: accepted,
      })
      expect(h.postedComments()).toEqual([expect.stringContaining("could not be answered")])
      h.config.gates.pop()
      expect(await h.runWithToken(), h.logs.join("\n")).toContain(
        "updated by feedback round 1 of 5",
      )
      expect(h.roles.architects).toHaveLength(1)
      expect(await remoteHead(h)).toBe(accepted)
      expect((await h.saved())?.delivery).toMatchObject({
        head: accepted,
        rounds: 1,
        boundary: saved?.delivery?.round?.boundary,
      })
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a feedback round is refused before admission on an uncommitted plan record, changing nothing",
  async () => {
    const h = await feedbackHarness("feedback-dirty")
    try {
      await changesRequested(h)
      const before = JSON.stringify(await h.saved())
      await writeFile(join(h.root, "docs/plans", FEEDBACK_SLUG, "stray.md"), "stray\n")
      const report = await h.runWithToken()
      expect(report).toContain(
        "refused: the plan records under docs/plans have uncommitted changes",
      )
      expect(h.roles.architects).toHaveLength(0)
      expect(JSON.stringify(await h.saved())).toBe(before)
      expect(h.postedComments()).toHaveLength(0)
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a feedback round runs beside the person's uncommitted changes outside the plan records and leaves them as they were",
  async () => {
    const h = await feedbackHarness("feedback-person-work")
    try {
      await changesRequested(h)
      await writeFile(join(h.root, "stray.txt"), "stray\n")
      await writeFile(join(h.root, "staged.txt"), "staged\n")
      await gitOk(h.root, ["add", "--", "staged.txt"])
      const before = await gitOk(h.root, ["status", "--porcelain"])
      expect(await h.runWithToken(), h.logs.join("\n")).toContain(
        "updated by feedback round 1 of 5",
      )
      expect(await gitOk(h.root, ["status", "--porcelain"])).toBe(before)
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a changed remote refuses feedback admission before reading a merged request and never exposes its URL",
  async () => {
    const h = await feedbackHarness("feedback-merged-fetch")
    try {
      await h.runWithToken()
      const head = await branchHead(h.root, FEEDBACK_BRANCH)
      h.github.merge(1, await mergeOnForge(await requestFixture(h, head), "merge"))
      const url = `https://${URL_CREDENTIALS}@127.0.0.1:1/acme/widgets.git`
      await gitOk(h.root, ["remote", "set-url", "origin", url])
      const before = await h.saved()
      const base = await branchHead(h.root, "main")
      const asked = h.github.requests.length
      const report = await h.runWithToken()
      expect(report).toStartWith("refused: the delivery destination changed")
      expect(h.github.requests).toHaveLength(asked)
      const saved = await h.saved()
      expect(saved?.phase).toBe("review")
      expect(saved?.delivery).toEqual(before?.delivery)
      expect(await branchHead(h.root, "main")).toBe(base)
      const leaks = [URL_CREDENTIALS, url, redactUrlCredentials(url), DELIVERY_TOKEN]
      const lines = [report, ...h.logs]
      expect(lines.filter((line) => leaks.some((leak) => line.includes(leak)))).toEqual([])
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)
