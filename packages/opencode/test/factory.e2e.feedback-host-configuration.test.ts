/** A feedback round whose plan branch holds host configuration stops with its cause, never fails. */
import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { saveCheckpoint } from "@makina/core/checkpoint.ts"
import { answerDeliveredPlan } from "@makina/core/deliveryStart.ts"
import { INVOKING_SESSION_ID_KEY } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { branchHead } from "@makina/core/gitRepository.ts"
import { mergeOnForge } from "@makina/core/test/deliveryFixtures.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { DELIVERY_TOKEN, DELIVERY_TOKEN_VARIABLE } from "./factoryDeliveryE2e.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import {
  attachCheckout,
  FEEDBACK_BRANCH,
  FEEDBACK_SLUG,
  type FeedbackHarness,
  feedbackHarness,
  REVIEWER,
  remoteHead,
  requestFixture,
} from "./factoryFeedbackE2e.ts"
import { neutralView } from "./neutralSession.ts"

registerFactoryE2eHooks()

/** A path of host configuration a person commits on the plan branch after it was delivered. */
const SETTINGS = ".claude/settings.json"

/**
 * A delivered run whose delivered head holds {@link SETTINGS}, as a run delivered before the final plan
 * gates judged host configuration leaves it: the commit is on the plan branch and the remote, and the
 * delivery record names it. Resolves with the head the run delivered before that.
 */
async function olderDeliveredHead(
  h: FeedbackHarness,
): Promise<{ delivered: string; older: string }> {
  await h.runWithToken()
  const delivered = await remoteHead(h)
  await attachCheckout(h)
  await mkdir(dirname(join(h.checkout, SETTINGS)), { recursive: true })
  await writeFile(join(h.checkout, SETTINGS), "{}\n")
  await gitOk(h.checkout, ["add", "-A", "-f"])
  await gitOk(h.checkout, [
    "commit",
    "-q",
    "-m",
    "chore: an older run delivered host configuration",
  ])
  const older = await branchHead(h.root, FEEDBACK_BRANCH)
  await gitOk(h.root, ["push", "-q", "origin", `${older}:refs/heads/${FEEDBACK_BRANCH}`, "--force"])
  const record = await h.saved()
  if (record?.delivery === undefined) {
    throw new Error("the delivered run has no delivery record")
  }
  record.delivery.head = older
  await saveCheckpoint(h.root, record)
  return { delivered, older }
}

/** The start the implement tool makes of the fixture's plan before any run: the answer, or undefined. */
async function toolStart(h: FeedbackHarness): Promise<string | undefined> {
  const answer = await withEnv({ [DELIVERY_TOKEN_VARIABLE]: DELIVERY_TOKEN }, () =>
    answerDeliveredPlan({
      api: neutralView(h.api),
      root: h.root,
      plan: h.plan,
      config: h.config,
      [INVOKING_SESSION_ID_KEY]: "fake-parent",
      toolCalling: "code-mode",
      log: (text) => h.logs.push(text),
    }),
  )
  return answer?.report
}

/** The cause of the stop: worded for a request that holds host configuration, with no way to fix it in place. */
const CAUSE = `refused: the delivered branch ${FEEDBACK_BRANCH} changes ${SETTINGS} is host configuration, which OpenCode or Claude Code loads settings, programs or code from, so no factory role changes it and the host takes in no change of it; a person makes that change; no answer was pushed and the request is as it was. No feedback round can be delivered on a request that holds such a change: merge the pull request yourself if you want that change, or close it`

test(
  "a feedback round on a delivered branch that holds host configuration stops with a cause that names only what works, runs no gate and pushes nothing",
  async () => {
    const h = await feedbackHarness("feedback-host-configuration")
    try {
      const { delivered, older } = await olderDeliveredHead(h)
      h.github.submitReview(1, { author: REVIEWER, state: "CHANGES_REQUESTED", body: "Rename it" })
      const report = await h.runWithToken()
      expect(report).toStartWith(`stopped safely in feedback round 1 of 5; reason: ${CAUSE}`)
      expect(report).toContain(
        "the round's answer was discarded, uncounted, and nothing was pushed to the pull request",
      )
      expect(report).toContain(
        "; once you have merged the pull request, resuming the plan lands it",
      )
      expect(report).not.toContain("could not complete")
      expect(report).not.toContain("take the change out of the plan branch")
      expect(report).not.toContain("run the plan again")
      const saved = await h.saved()
      expect(saved?.phase).toBe("stopped")
      expect(saved?.failureReason).toBeUndefined()
      expect(saved?.stopReason).toBe(CAUSE)
      expect(saved?.delivery?.round).toBeUndefined()
      expect(await remoteHead(h)).toBe(older)
      expect(delivered).not.toBe(older)
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "after that stop the person merges the request, and the plan looked at again lands it without a host configuration judgement",
  async () => {
    const h = await feedbackHarness("feedback-host-configuration-merged")
    try {
      const { older } = await olderDeliveredHead(h)
      h.github.submitReview(1, { author: REVIEWER, state: "CHANGES_REQUESTED", body: "Rename it" })
      expect(await h.runWithToken()).toContain(CAUSE)
      const merged = await mergeOnForge(await requestFixture(h, older), "merge")
      h.github.merge(1, merged)
      expect(await toolStart(h), h.logs.join("\n")).toStartWith(
        `completed: plan ${FEEDBACK_SLUG} — `,
      )
      expect(await branchHead(h.root, "main")).toBe(merged)
      expect((await h.saved())?.phase).toBe("landed")
      expect(await readFile(join(h.root, SETTINGS), "utf8")).toBe("{}\n")
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)
