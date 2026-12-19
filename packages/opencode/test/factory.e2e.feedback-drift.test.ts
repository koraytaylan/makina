import { expect, test } from "bun:test"
import { gitOk, shortOid } from "@makina/core/git.ts"
import { BRANCH_REF_PREFIX, branchHead } from "@makina/core/gitRepository.ts"
import { UNAUTHORIZED } from "@makina/core/test/httpServer.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import {
  acceptingReviewer,
  answeringArchitect,
  changesRequested,
  FEEDBACK_BRANCH,
  type FeedbackHarness,
  feedbackHarness,
  GITLAB_REVIEWER,
  gitlabFeedbackHarness,
  remoteHead,
} from "./factoryFeedbackE2e.ts"

registerFactoryE2eHooks()

for (const change of ["closed", "merged", "retargeted", "deleted", "rewound"] as const) {
  test(
    `a request ${change} during review blocks publication and keeps the gated answer`,
    async () => {
      const h: FeedbackHarness = await feedbackHarness(`feedback-${change}`, (roles, checkout) => ({
        integrationFix: answeringArchitect(checkout, roles),
        integration: async (args) => {
          if (change === "closed") {
            h.github.close(1)
          } else if (change === "merged") {
            h.github.merge(1)
          } else if (change === "retargeted") {
            h.github.retarget(1, "elsewhere")
          } else if (change === "deleted") {
            await gitOk(h.remote, ["update-ref", "-d", BRANCH_REF_PREFIX + FEEDBACK_BRANCH])
          } else {
            await gitOk(h.remote, ["update-ref", BRANCH_REF_PREFIX + FEEDBACK_BRANCH, "main"])
          }
          return acceptingReviewer(roles)(args)
        },
      }))
      try {
        const before = await changesRequested(h)
        const report = await h.runWithToken()
        expect(report, h.logs.join("\n")).toStartWith(
          "stopped safely while pushing feedback round 1 of 5; reason: ",
        )
        const answered = await branchHead(h.root, FEEDBACK_BRANCH)
        expect(answered).not.toBe(before.head)
        const reason = {
          closed: "closed",
          merged: `merged. Check the saved answer ${shortOid(answered)} on ${FEEDBACK_BRANCH}. A named resume verifies and lands the merge without pushing the answer`,
          retargeted: "elsewhere",
          deleted: "was moved or deleted",
          rewound: "delivered head",
        }[change]
        expect(report).toContain(reason)
        expect(report).toContain("can publish only while it is open")
        const saved = await h.saved()
        expect(saved?.phase).toBe("stopped")
        expect(saved?.delivery).toMatchObject({
          head: before.head,
          rounds: 0,
          feedbackStopped: true,
        })
        expect(saved?.delivery?.round).toMatchObject({
          kept: answered,
          gated: true,
          combinedTreeProof: true,
        })
        expect(await h.runWithToken()).toContain(reason)
        expect((await h.saved())?.delivery).toEqual(saved?.delivery)
        expect(h.roles.architects).toHaveLength(1)
        let expected = before.head
        if (change === "rewound") {
          expected = await branchHead(h.remote, "main")
        } else if (change === "deleted") {
          expected = ""
        }
        expect(await remoteHead(h)).toBe(expected)
        expect(h.postedComments()).toHaveLength(0)
        expect(report).not.toContain(h.remote)
      } finally {
        await h.github.stop()
      }
    },
    FACTORY_TEST_TIMEOUT_MS,
  )
}

test(
  "an unavailable request check stops publication until a resume verifies the saved answer can be pushed",
  async () => {
    const h = await gitlabFeedbackHarness("feedback-check-fault")
    try {
      await h.runWithToken()
      const delivered = await remoteHead(h)
      h.gitlab.setHead(1, delivered)
      h.gitlab.addDiscussion(
        1,
        { author: GITLAB_REVIEWER, body: "Rename it" },
        { resolvable: true },
      )
      h.gitlab.intercept((request) => {
        if (h.roles.reviewers.length > 0 && request.path.endsWith("/merge_requests/1")) {
          return Response.json({ message: "Unauthorized" }, { status: UNAUTHORIZED })
        }
      })
      const report = await h.runWithToken()
      expect(report).toContain("could not be checked on GitLab")
      expect(await remoteHead(h)).toBe(delivered)
      const saved = await h.saved()
      expect(saved?.delivery).toMatchObject({ head: delivered, rounds: 0, round: { gated: true } })
      expect(h.gitlab.requests.filter((request) => request.path.endsWith("/notes"))).toHaveLength(0)
      h.gitlab.intercept(undefined)
      expect(await h.runWithToken()).toContain("updated by feedback round 1")
      expect(saved?.delivery?.round?.kept).toBe(await remoteHead(h))
      expect(h.roles.architects).toHaveLength(1)
    } finally {
      await h.gitlab.stop()
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)
