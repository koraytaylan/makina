import { expect, test } from "bun:test"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { MAX_SCOPE_SESSION_RESTARTS } from "@makina/core/factoryArchitect.ts"
import { gitOk } from "@makina/core/git.ts"
import { SessionTransportError } from "@makina/core/sessionTransportError.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import {
  addNotice,
  correctionSessions,
  failingPlanTier,
  planBranchSubjects,
  planCheckout,
  spentCorrections,
} from "./factoryE2eCorrectionHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import type { Harness } from "./factoryE2eHarness.ts"
import { verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/** A reviewer turn that lost its provider connection. */
function lostConnection(): never {
  throw new SessionTransportError("provider.transport: getaddrinfo EAI_AGAIN host")
}

test(
  "a correction reviewer that lost its provider connection is replaced by a fresh reviewer of the same correction, and no correction is spent",
  async () => {
    let reviews = 0
    const h: Harness = await failingPlanTier("plan-gate-reviewer-lost", {
      integrationFix: () => addNotice(h),
      integration: () => {
        reviews += 1
        if (reviews === 1) {
          lostConnection()
        }
        return verdictReply("ACCEPT")
      },
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    expect(correctionSessions(h, "Architect")).toBe(1)
    expect(correctionSessions(h, "Reviewer")).toBe(2)
    expect(h.logs).toContainEqual(
      expect.stringContaining(
        `plan gate correction reviewer session lost its provider connection (1/${MAX_SCOPE_SESSION_RESTARTS}); a fresh reviewer judges the same correction`,
      ),
    )
    expect(await spentCorrections(h)).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a correction reviewer that delivered no verdict is replaced by a fresh reviewer of the same correction, and no correction is spent",
  async () => {
    const h: Harness = await failingPlanTier("plan-gate-reviewer-silent", {
      integrationFix: () => addNotice(h),
      // The first reviewer answers its packet and its format correction without a verdict.
      integration: ({ ordinal }) => {
        if (ordinal <= 2) {
          return "I looked at it."
        }
        return verdictReply("ACCEPT")
      },
    })
    expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
    expect(correctionSessions(h, "Architect")).toBe(1)
    expect(correctionSessions(h, "Reviewer")).toBe(2)
    expect(h.logs).toContainEqual(
      expect.stringContaining(
        `plan gate correction reviewer session delivered no verdict (1/${MAX_SCOPE_SESSION_RESTARTS}); a fresh reviewer judges the same correction`,
      ),
    )
    expect(await spentCorrections(h)).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a correction whose every reviewer loses its connection is discarded once the fresh reviewers are spent, and the plan fails with that reason",
  async () => {
    const h: Harness = await failingPlanTier("plan-gate-reviewers-spent", {
      integrationFix: () => addNotice(h),
      integration: lostConnection,
    })
    h.config.gateCorrections = 1
    const report = await h.run()
    expect(report).toStartWith("failed: final plan gates did not pass")
    expect(report).toContain("the correction did not complete: provider.transport")
    expect(correctionSessions(h, "Architect")).toBe(1)
    expect(correctionSessions(h, "Reviewer")).toBe(MAX_SCOPE_SESSION_RESTARTS + 1)
    expect(await planBranchSubjects(h)).not.toContainEqual(
      expect.stringContaining("correct the plan tree"),
    )
    expect((await gitOk(planCheckout(h), ["status", "--porcelain"])).trim()).toBe("")
    expect(await spentCorrections(h)).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stop seen after a correction reviewer was lost starts no fresh reviewer and spends no correction",
  async () => {
    const h: Harness = await failingPlanTier("plan-gate-reviewer-lost-stop", {
      integrationFix: () => addNotice(h),
      integration: async () => {
        await requestStop(h.root, PLAN_SLUG, "dashboard")
        return lostConnection()
      },
    })
    expect(await h.run()).toStartWith("stopped")
    expect(correctionSessions(h, "Reviewer")).toBe(1)
    expect((await gitOk(planCheckout(h), ["status", "--porcelain"])).trim()).toBe("")
    expect(await planBranchSubjects(h)).not.toContainEqual(
      expect.stringContaining("correct the plan tree"),
    )
    expect(await spentCorrections(h)).toBe(0)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
