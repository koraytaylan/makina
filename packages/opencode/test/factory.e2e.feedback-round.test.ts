import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { saveCheckpoint } from "@makina/core/checkpoint.ts"
import { shortOid } from "@makina/core/git.ts"
import { branchHead } from "@makina/core/gitRepository.ts"
import { SessionTransportError } from "@makina/core/sessionTransportError.ts"
import { mergeOnForge } from "@makina/core/test/deliveryFixtures.ts"
import { UNAUTHORIZED } from "@makina/core/test/httpServer.ts"
import { required } from "@makina/core/test/required.ts"
import { DELIVERY_TOKEN } from "./factoryDeliveryE2e.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { verdictReply } from "./factoryE2eScripts.ts"
import {
  ANSWER_FILE,
  answeringArchitect,
  checkoutPresent,
  FEEDBACK_BRANCH,
  FEEDBACK_SLUG,
  feedbackHarness,
  GITLAB_REVIEWER,
  gitlabFeedbackHarness,
  onPlanBranch,
  planSubjects,
  REVIEWER,
  remoteHead,
  requestFixture,
} from "./factoryFeedbackE2e.ts"

/** The tool's name in any case: no comment a reader sees holds it. */
const NAMES_THE_TOOL = /makina/iu

registerFactoryE2eHooks()

test(
  "answered feedback is not answered again, a later review starts the next round, and no token or remote URL is written anywhere",
  async () => {
    const h = await feedbackHarness("feedback-second-round")
    try {
      await h.runWithToken()
      h.github.submitReview(1, { author: REVIEWER, state: "CHANGES_REQUESTED", body: "Rename it" })
      await h.runWithToken()
      expect(await h.runWithToken()).toStartWith("nothing to run:")
      expect(h.roles.architects).toHaveLength(1)
      expect((await h.saved())?.delivery?.rounds).toBe(1)
      h.github.submitReview(1, {
        author: REVIEWER,
        state: "CHANGES_REQUESTED",
        body: "Document it",
      })
      const report = await h.runWithToken()
      expect(report, h.logs.join("\n")).toContain("updated by feedback round 2 of 5")
      expect(h.roles.architects[1]).toContain("Document it")
      expect(h.roles.architects[1]).not.toContain("Rename it")
      // The first round's comment is by the token's account, which may write; its id keeps it out.
      expect(h.roles.architects[1]).not.toContain("The review feedback is answered in")
      expect((await h.saved())?.delivery?.posted).toHaveLength(2)
      expect(await remoteHead(h)).toBe(await branchHead(h.root, FEEDBACK_BRANCH))
      expect((await h.saved())?.delivery?.rounds).toBe(2)
      expect(h.postedComments()).toHaveLength(2)
      const written = [report, ...h.logs, ...h.roles.architects, ...h.postedComments()]
      expect(written.join("\n")).not.toContain(DELIVERY_TOKEN)
      expect(written.join("\n")).not.toContain(h.remote)
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a round's reviewer that lost its provider connection is replaced by a fresh reviewer of the same answer, which spends no second answer",
  async () => {
    const h = await feedbackHarness("feedback-reviewer-lost", (roles, checkout) => ({
      integrationFix: answeringArchitect(checkout, roles),
      integration: ({ prompt }) => {
        roles.reviewers.push(prompt)
        if (roles.reviewers.length === 1) {
          throw new SessionTransportError("provider.transport: getaddrinfo EAI_AGAIN host")
        }
        return verdictReply("ACCEPT")
      },
    }))
    try {
      await h.runWithToken()
      h.github.submitReview(1, { author: REVIEWER, state: "CHANGES_REQUESTED", body: "Rename it" })
      const report = await h.runWithToken()
      expect(report, h.logs.join("\n")).toContain("updated by feedback round 1 of 5")
      expect(h.roles.architects).toHaveLength(1)
      expect(h.roles.reviewers).toHaveLength(2)
      expect(h.roles.reviewers[1]).toBe(h.roles.reviewers[0])
      expect((await h.saved())?.delivery?.rounds).toBe(1)
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a spent review budget posts once across resumes and a higher budget lets the next round run",
  async () => {
    const h = await feedbackHarness("feedback-budget")
    try {
      h.config.reviewRounds = 1
      await h.runWithToken()
      h.github.submitReview(1, { author: REVIEWER, state: "CHANGES_REQUESTED", body: "Rename it" })
      await h.runWithToken()
      const answered = await branchHead(h.root, FEEDBACK_BRANCH)
      const cursor = (await h.saved())?.delivery?.feedbackCursor
      h.github.submitReview(1, { author: REVIEWER, state: "CHANGES_REQUESTED", body: "More" })
      const report = await h.runWithToken()
      expect(report).toStartWith("stopped safely before a feedback round; reason: ")
      expect(report).toContain("has spent its 1 feedback round (review_rounds under [caps]")
      expect(h.roles.architects).toHaveLength(1)
      expect(await branchHead(h.root, FEEDBACK_BRANCH)).toBe(answered)
      expect(await remoteHead(h)).toBe(answered)
      const saved = await h.saved()
      expect(saved?.phase).toBe("stopped")
      expect(saved?.delivery).toMatchObject({ head: answered, rounds: 1, feedbackCursor: cursor })
      expect(h.postedComments()).toHaveLength(2)
      expect(h.postedComments()[1]).toStartWith(
        "This request has spent its 1 feedback round, so this feedback is not answered. A person continues: answer it by hand, or raise the cap on feedback rounds and resume the plan ",
      )
      expect(await h.runWithToken()).toContain("has spent its 1 feedback round")
      expect(h.postedComments()).toHaveLength(2)
      expect((await h.saved())?.delivery).toEqual(saved?.delivery)
      h.config.reviewRounds = 2
      expect(await h.runWithToken()).toContain("updated by feedback round 2 of 2")
      h.github.submitReview(1, { author: REVIEWER, state: "CHANGES_REQUESTED", body: "Again" })
      expect(await h.runWithToken()).toContain("has spent its 2 feedback rounds")
      expect(h.postedComments().at(-1)).toStartWith("This request has spent its 2 feedback rounds")
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a refused budget notice leaves the limit unreported until the forge accepts a retry",
  async () => {
    const h = await gitlabFeedbackHarness("feedback-budget-retry")
    try {
      await h.runWithToken()
      h.gitlab.setHead(1, await remoteHead(h))
      h.gitlab.addDiscussion(1, { author: GITLAB_REVIEWER, body: "More" }, { resolvable: true })
      const saved = required(await h.saved(), "delivered checkpoint")
      const delivery = required(saved.delivery, "delivery")
      delivery.rounds = h.config.reviewRounds
      await saveCheckpoint(h.root, saved)
      h.gitlab.intercept((request) => {
        if (request.method === "POST" && request.path.endsWith("/notes")) {
          return Response.json({ message: "Cannot post" }, { status: UNAUTHORIZED })
        }
      })
      expect(await h.runWithToken()).toContain("the comment saying so was not posted")
      expect((await h.saved())?.delivery).toEqual({ ...delivery, feedbackStopped: true })
      h.gitlab.intercept(undefined)
      expect(await h.runWithToken()).toContain("has spent its")
      const retried = (await h.saved())?.delivery
      expect(retried?.notifiedReviewLimit).toBe(h.config.reviewRounds)
      expect(retried?.posted).toHaveLength(1)
      expect(h.roles.architects).toHaveLength(0)
      expect(await remoteHead(h)).toBe(delivery.head)
    } finally {
      await h.gitlab.stop()
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a GitLab merge request's unresolved discussion is answered by a round, pushed and commented on",
  async () => {
    const h = await gitlabFeedbackHarness("feedback-gitlab")
    try {
      expect(await h.runWithToken()).toStartWith(`delivered: plan ${FEEDBACK_SLUG}`)
      h.gitlab.setHead(1, await remoteHead(h))
      h.gitlab.addDiscussion(
        1,
        { author: GITLAB_REVIEWER, body: "Rename it" },
        { resolvable: true },
      )
      const report = await h.runWithToken()
      expect(report, h.logs.join("\n")).toContain("updated by feedback round 1 of 5")
      const answered = await branchHead(h.root, FEEDBACK_BRANCH)
      expect(await remoteHead(h)).toBe(answered)
      expect(h.roles.architects[0]).toContain("Rename it")
      expect((await h.saved())?.delivery).toMatchObject({
        forge: "gitlab",
        head: answered,
        rounds: 1,
      })
      const notes = h.gitlab.requests.filter(
        (request) => request.method === "POST" && request.path.endsWith("/notes"),
      )
      expect(notes).toHaveLength(1)
      expect(JSON.stringify(notes[0]?.body)).toContain("feedback round 1 of 5")
      expect(JSON.stringify(notes[0]?.body)).toContain("@ada (1 note)")
      expect(await h.runWithToken()).toStartWith("nothing to run:")
    } finally {
      await h.gitlab.stop()
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "the whole pipeline: implement, deliver, changes requested, a round, the request merged, the plan landed; the accepted round pushes its reviewed and gated answer, comments once, and rests in review",
  async () => {
    const h = await feedbackHarness("feedback-pipeline")
    try {
      await h.runWithToken()
      const delivered = await branchHead(h.root, FEEDBACK_BRANCH)
      h.github.submitReview(1, { author: REVIEWER, state: "CHANGES_REQUESTED", body: "Rename it" })
      const roundReport = await h.runWithToken()
      const answered = await branchHead(h.root, FEEDBACK_BRANCH)
      const saved = await h.saved()
      expect(roundReport, h.logs.join("\n")).toBe(
        `delivered: plan ${FEEDBACK_SLUG} — pull request ${saved?.delivery?.url} updated by feedback round 1 of 5: ${shortOid(answered)} pushed to ${FEEDBACK_BRANCH} after an independent review and the final plan gates passed; it lands on main when the request is merged`,
      )
      expect(answered).not.toBe(delivered)
      expect(await remoteHead(h)).toBe(answered)
      expect(await onPlanBranch(h, ANSWER_FILE)).toBe("answer 1\n")
      expect((await planSubjects(h))[0]).toBe(
        "fix: answer the review feedback of feedback round 1 of 5",
      )
      // The run rests in review again, so the checkout the round attached is gone.
      expect(await checkoutPresent(h)).toBe(false)
      // The feedback reached the architect as quoted data; the reviewer judged the answer's diff.
      expect(h.roles.architects[0]).toContain("Rename it")
      expect(h.roles.architects[0]).toContain("BEGIN REVIEW FEEDBACK")
      expect(h.roles.reviewers[0]).toContain(`+++ b/${ANSWER_FILE}`)
      expect(saved?.phase).toBe("review")
      expect(saved?.delivery).toMatchObject({ head: answered, rounds: 1 })
      expect(saved?.delivery?.feedbackCursor).toBeString()
      expect(saved?.delivery?.round).toBeUndefined()
      expect(h.postedComments()).toEqual([expect.stringContaining("feedback round 1 of 5")])
      expect(h.postedComments()[0]).toContain("@ana (1 note)")
      expect(h.postedComments()[0]).not.toContain("Rename it")
      // The comment is the text alone: nothing in it, shown or hidden, names the tool or marks it.
      expect(h.postedComments()[0]).not.toMatch(NAMES_THE_TOOL)
      expect(h.postedComments()[0]).not.toContain("<!--")
      expect(saved?.delivery?.posted).toEqual([`comment:${h.github.comments(1)[0]?.id}`])
      h.github.submitReview(1, { author: REVIEWER, state: "APPROVED", body: "Thanks" })
      expect(await h.runWithToken()).toStartWith("nothing to run:")
      const merged = await mergeOnForge(await requestFixture(h, answered), "merge")
      h.github.merge(1, merged)
      const report = await h.runWithToken()
      expect(report, h.logs.join("\n")).toStartWith(`completed: plan ${FEEDBACK_SLUG} — `)
      expect(await branchHead(h.root, "main")).toBe(merged)
      expect(await readFile(join(h.root, ANSWER_FILE), "utf8")).toBe("answer 1\n")
      expect((await h.saved())?.phase).toBe("landed")
      expect((await h.saved())?.delivery?.rounds).toBe(1)
      expect(h.roles.architects).toHaveLength(1)
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)
