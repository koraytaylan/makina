import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { saveCheckpoint, stopRequestPath } from "@makina/core/checkpoint.ts"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { gitOk, shortOid } from "@makina/core/git.ts"
import { BRANCH_REF_PREFIX, branchHead } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { foreignCommit } from "@makina/core/test/gitRemoteFixtures.ts"
import { DELIVERY_TOKEN } from "./factoryDeliveryE2e.ts"
import type { ScriptHandler } from "./factoryE2eFakeSession.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { verdictReply } from "./factoryE2eScripts.ts"
import {
  ANSWER_FILE,
  acceptingReviewer,
  answeringArchitect,
  attachCheckout,
  changesRequested,
  checkoutPresent,
  FEEDBACK_BRANCH,
  FEEDBACK_SLUG,
  type FeedbackHarness,
  feedbackHarness,
  GITLAB_REVIEWER,
  gitlabFeedbackHarness,
  onPlanBranch,
  type RoundRoles,
  remoteHead,
  requestFixture,
} from "./factoryFeedbackE2e.ts"

registerFactoryE2eHooks()

/** The status of a fault on the forge's side. */
const SERVER_ERROR = 500

/** Where a discarded round leaves the run: in review, uncounted, at the delivered head, with no checkout. */
async function discardedState(h: FeedbackHarness) {
  const saved = await h.saved()
  return {
    phase: saved?.phase,
    rounds: saved?.delivery?.rounds,
    head: saved?.delivery?.head,
    cursor: saved?.delivery?.feedbackCursor,
    round: saved?.delivery?.round,
    planBranch: await branchHead(h.root, FEEDBACK_BRANCH),
    remote: await remoteHead(h),
    checkout: await checkoutPresent(h),
    comments: h.postedComments(),
  }
}

/** The state a stop before the push must leave: the round discarded and the feedback still waiting. */
function discarded(before: { head: string; cursor?: string }) {
  return {
    phase: "review" as const,
    rounds: 0,
    head: before.head,
    cursor: before.cursor,
    round: undefined,
    planBranch: before.head,
    remote: before.head,
    checkout: false,
    comments: [],
  }
}

/** A handler that requests the run's stop, then answers as `then` does. */
function stoppingFirst(h: () => FeedbackHarness, then: ScriptHandler): ScriptHandler {
  let stopped = false
  return async (scripted) => {
    if (!stopped) {
      stopped = true
      await requestStop(h().root, FEEDBACK_SLUG, "dashboard")
    }
    return then(scripted)
  }
}

for (const role of ["architect", "reviewer"] as const) {
  test(
    `a stop during the round's ${role} discards the round uncounted, and the next run answers the same feedback`,
    async () => {
      let harness: FeedbackHarness | undefined
      const current = () => harness as FeedbackHarness
      const script = (roles: RoundRoles, checkout: () => string) => {
        const architect = answeringArchitect(checkout, roles)
        const reviewer = acceptingReviewer(roles)
        if (role === "architect") {
          return { integrationFix: stoppingFirst(current, architect), integration: reviewer }
        }
        return { integrationFix: architect, integration: stoppingFirst(current, reviewer) }
      }
      const h = await feedbackHarness(`feedback-stop-${role}`, script)
      harness = h
      try {
        const before = await changesRequested(h)
        const report = await h.runWithToken()
        expect(report, h.logs.join("\n")).toStartWith("stopped safely during feedback round 1 of 5")
        expect(report).toContain("the round's changes were discarded and nothing was pushed")
        expect(await discardedState(h)).toEqual(discarded(before))
        expect(await h.runWithToken()).toContain("updated by feedback round 1 of 5")
        expect(h.roles.architects.at(-1)).toContain("Rename it")
        expect((await h.saved())?.delivery?.rounds).toBe(1)
      } finally {
        await h.github.stop()
      }
    },
    FACTORY_TEST_TIMEOUT_MS,
  )
}

test(
  "a stop while the final plan gates judge the answer discards the round before anything is pushed",
  async () => {
    const h = await feedbackHarness("feedback-stop-gates")
    try {
      const before = await changesRequested(h)
      const marker = stopRequestPath(h.root, FEEDBACK_SLUG)
      await mkdir(dirname(marker), { recursive: true })
      h.config.gates.push({ name: "stops", command: `printf '{}' > '${marker}'` })
      const report = await h.runWithToken()
      expect(report, h.logs.join("\n")).toStartWith("stopped safely during feedback round 1 of 5")
      expect(await discardedState(h)).toEqual(discarded(before))
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a changed request head leaves feedback waiting without starting a role or spending a round",
  async () => {
    const h = await feedbackHarness("feedback-push-rejected")
    try {
      const before = await changesRequested(h)
      const fixture = await requestFixture(h, before.head)
      const foreign = await foreignCommit(fixture, {
        branch: FEEDBACK_BRANCH,
        ref: `refs/heads/${FEEDBACK_BRANCH}`,
        name: "contributor",
      })
      const report = await h.runWithToken()
      expect(report, h.logs.join("\n")).toContain(`delivered head ${shortOid(before.head)}`)
      expect(report).toContain(shortOid(foreign))
      expect(report).not.toContain(h.remote)
      expect(h.roles).toEqual({ architects: [], reviewers: [] })
      expect(await discardedState(h)).toEqual({ ...discarded(before), remote: foreign })
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a deleted remote branch leaves feedback waiting even when the forge still reports the delivered head",
  async () => {
    const h = await feedbackHarness("feedback-deleted")
    try {
      const before = await changesRequested(h)
      await gitOk(h.remote, ["update-ref", "-d", BRANCH_REF_PREFIX + FEEDBACK_BRANCH])
      const report = await h.runWithToken()
      expect(report, h.logs.join("\n")).toContain("the remote has no ref")
      expect(report).not.toContain(h.remote)
      expect(h.roles).toEqual({ architects: [], reviewers: [] })
      expect(await discardedState(h)).toEqual({ ...discarded(before), remote: "" })
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a comment that cannot be posted after the push stops the run with the feedback recorded as answered",
  async () => {
    const h = await gitlabFeedbackHarness("feedback-comment-fault")
    try {
      await h.runWithToken()
      h.gitlab.setHead(1, await remoteHead(h))
      h.gitlab.addDiscussion(
        1,
        { author: GITLAB_REVIEWER, body: "Rename it" },
        { resolvable: true },
      )
      h.gitlab.intercept((request) => {
        if (request.method === "POST" && request.path.endsWith("/notes")) {
          return Response.json({ message: "500 Internal Server Error" }, { status: SERVER_ERROR })
        }
      })
      const report = await h.runWithToken()
      expect(report, h.logs.join("\n")).toStartWith(
        "stopped safely after pushing feedback round 1 of 5; reason: ",
      )
      expect(report).toContain("could not be posted")
      const answered = await branchHead(h.root, FEEDBACK_BRANCH)
      expect(await remoteHead(h)).toBe(answered)
      const saved = await h.saved()
      expect(saved?.phase).toBe("stopped")
      expect(saved?.delivery).toMatchObject({ head: answered, rounds: 1 })
      expect(saved?.delivery?.feedbackCursor).toBeString()
      expect(saved?.delivery?.round).toBeUndefined()
      expect(report).not.toContain(DELIVERY_TOKEN)
    } finally {
      await h.gitlab.stop()
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a crash after the round started is settled from its record: unreviewed edits go, and the round runs again",
  async () => {
    const h = await feedbackHarness("feedback-crash-early")
    try {
      const before = await changesRequested(h)
      const saved = await h.saved()
      if (saved?.delivery === undefined) {
        throw new Error("the delivered run has no delivery record")
      }
      saved.phase = "integrating"
      saved.delivery.round = { kept: before.head, cursor: "2020-01-01T00:00:00Z" }
      await saveCheckpoint(h.root, saved)
      await attachCheckout(h)
      await writeFile(join(h.checkout, ANSWER_FILE), "unreviewed\n")
      const report = await h.runWithToken()
      expect(report, h.logs.join("\n")).toContain("updated by feedback round 1 of 5")
      expect(h.roles.architects).toHaveLength(1)
      expect((await h.saved())?.delivery?.rounds).toBe(1)
      expect(await onPlanBranch(h, ANSWER_FILE)).toBe("answer 1\n")
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test.each(["before", "after"])(
  "a crash %s the push resumes the gated answer with no role",
  async (when) => {
    const h = await feedbackHarness("feedback-crash-gated", (roles) => ({
      integrationFix: ({ prompt }) => {
        roles.architects.push(prompt)
        return "unexpected"
      },
      integration: () => verdictReply("REJECT", [{ title: "unexpected", severity: "major" }]),
    }))
    try {
      await changesRequested(h)
      await attachCheckout(h)
      await writeFile(join(h.checkout, ANSWER_FILE), "gated answer\n")
      const gated = await commitAll(h.checkout, "fix: answer the review feedback")
      const saved = await h.saved()
      if (saved?.delivery === undefined) {
        throw new Error("the delivered run has no delivery record")
      }
      saved.phase = "integrating"
      saved.delivery.round = { kept: gated, gated: true, cursor: "2030-01-01T00:00:00Z" }
      await saveCheckpoint(h.root, saved)
      if (when === "after") {
        await gitOk(h.root, ["push", "origin", FEEDBACK_BRANCH])
      }
      const report = await h.runWithToken()
      expect(report, h.logs.join("\n")).toContain("updated by feedback round 1 of 5")
      expect(h.roles.architects).toHaveLength(0)
      expect(await remoteHead(h)).toBe(gated)
      expect((await h.saved())?.delivery).toMatchObject({
        head: gated,
        rounds: 1,
        feedbackCursor: "2030-01-01T00:00:00Z",
      })
      expect((await h.saved())?.phase).toBe("review")
      // The resumed round holds no notes and no report, and its one comment says so.
      expect(h.postedComments()).toEqual([
        expect.stringContaining("The round was carried on after an interruption"),
      ])
      expect(h.postedComments()[0]).not.toContain("It answers the notes of")
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)
