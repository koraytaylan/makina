import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint } from "../src/checkpoint.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  ACCEPT,
  checkoutOf,
  DEVELOP,
  finalVerdictReply,
  verdictReply,
} from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "productive integration rounds continue past the configured cap and land in one run",
  async () => {
    let fixes = 0
    let reviews = 0
    const productiveFixRounds = 3
    const productiveReviewRounds = 4
    const lastConvergedFindings = 1
    const h = await harness("integration-productive", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => {
        reviews += 1
        const remaining = productiveFixRounds - fixes
        if (remaining <= 0) {
          return verdictReply("ACCEPT")
        }
        return verdictReply(
          "REJECT",
          Array.from({ length: remaining }, (_, index) => ({
            title: `finding ${reviews}-${index}`,
            severity: "major" as const,
          })),
        )
      },
      integrationFix: async ({ prompt }) => {
        fixes += 1
        await writeFile(join(checkoutOf(prompt), "docs", `integration-fix-${fixes}.md`), "fixed\n")
        return "Fix complete; the host still owns proof and acceptance."
      },
    })
    h.config.integrationReviewIterations = 2
    expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
    expect(fixes).toBe(productiveFixRounds)
    expect(reviews).toBe(productiveReviewRounds)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.integration?.rounds).toBe(
      productiveReviewRounds,
    )
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.integration?.lastFindings).toBe(
      lastConvergedFindings,
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "constant review findings stop at the configured cap instead of the hard ceiling",
  async () => {
    let reviews = 0
    let fixes = 0
    const h = await harness("integration-treadmill", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => {
        reviews += 1
        return verdictReply("REJECT", [{ title: "same finding", severity: "major" }])
      },
      integrationFix: async ({ prompt }) => {
        fixes += 1
        await writeFile(join(checkoutOf(prompt), "docs", `treadmill-${fixes}.md`), "fixed\n")
        return "Fix complete; the host still owns proof and acceptance."
      },
    })
    h.config.integrationReviewIterations = 2
    const report = await h.run()
    expect(report).toStartWith(
      "failed: integration review did not close (no integration review progress in 2 consecutive round(s)",
    )
    const expectedRounds = 3
    const expectedStalled = 2
    const bestFindings = 1
    expect(reviews).toBe(expectedRounds)
    expect(fixes).toBe(expectedRounds)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.integration).toMatchObject({
      rounds: expectedRounds,
      stalled: expectedStalled,
      lastFindings: bestFindings,
    })
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a regression after a no-change fix round is not progress against the best finding count",
  async () => {
    // Complete reviews report 3, then 1 (fix makes no change), then 2, 2 and 2
    // (fixes commit): neither 2 is fewer than the best count 1. Each committed
    // fix is judged by the next complete review, so the fourth round's fix
    // stalls only once the fifth review reports no improvement.
    const firstFindings = 3
    const bestFindings = 1
    const regressedFindings = 2
    const counts = [firstFindings, bestFindings, regressedFindings, regressedFindings]
    let reviews = 0
    let fixes = 0
    const findings = () => {
      const length = counts[Math.min(reviews, counts.length - 1)] ?? 0
      reviews += 1
      return Array.from({ length }, (_, index) => ({
        title: `regression finding ${reviews}-${index}`,
        severity: "major" as const,
      }))
    }
    const h = await harness("integration-regression-after-no-change", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => verdictReply("REJECT", findings()),
      finalIntegration: ({ prompt }) => finalVerdictReply(prompt, "REJECT", findings()),
      integrationFix: async ({ prompt }) => {
        fixes += 1
        // The second review's fix pass makes no product change.
        if (fixes !== 2) {
          await writeFile(join(checkoutOf(prompt), "docs", `regression-${fixes}.md`), "fixed\n")
        }
        return "Fix pass finished; the host owns proof and acceptance."
      },
    })
    const noProgressCap = 3
    h.config.integrationReviewIterations = noProgressCap
    const report = await h.run()
    const judgedRounds = counts.length + 1
    expect(report).toStartWith(
      `failed: integration review did not close (no integration review progress in ${noProgressCap} consecutive round(s) after ${judgedRounds} total round(s); best review finding count was ${bestFindings}`,
    )
    expect(reviews).toBe(judgedRounds)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.integration).toMatchObject({
      rounds: judgedRounds,
      stalled: noProgressCap,
      lastFindings: bestFindings,
    })
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a failed or stopped integration resumes at the persisted next round instead of restarting",
  async () => {
    const behavior: { accept: boolean } = { accept: false }
    const h = await harness("integration-resume-round", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => {
        if (behavior.accept) {
          return verdictReply("ACCEPT")
        }
        return verdictReply("REJECT", [{ title: "persist this round", severity: "major" }])
      },
      integrationFix: () => "No edits.",
    })
    h.config.integrationReviewIterations = 1
    expect(await h.run()).toStartWith("failed: integration review")
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    if (!checkpoint) {
      throw new Error("missing fixture checkpoint")
    }
    checkpoint.phase = "stopped"
    checkpoint.integration = { rounds: 2, stalled: 0 }
    await saveCheckpoint(h.root, checkpoint)
    h.logs.length = 0
    behavior.accept = true
    expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
    expect(h.logs.some((line) => line.includes("integration round 3"))).toBe(true)
    expect(h.logs.some((line) => line.includes("integration round 1"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "strictly converging rounds stop at the hard integration ceiling, which a stopped run's resume keeps and a failed run's resets",
  async () => {
    // Every complete review reports one finding fewer and every fix commits, so
    // each round is productive and only the hard ceiling can end the loop.
    // At most one fix batch per round, so fixer sessions count rounds exactly.
    const firstFindings = 8
    let reviews = 0
    let fixes = 0
    const findings = () => {
      const length = firstFindings - reviews
      reviews += 1
      return Array.from({ length }, (_, index) => ({
        title: `converging finding ${reviews}-${index}`,
        severity: "major" as const,
      }))
    }
    const h = await harness("integration-ceiling", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => verdictReply("REJECT", findings()),
      integrationFix: async ({ prompt }) => {
        fixes += 1
        await writeFile(join(checkoutOf(prompt), "docs", `converging-${fixes}.md`), "fixed\n")
        return "Fix complete; the host still owns proof and acceptance."
      },
    })
    h.config.integrationReviewIterations = 1
    const ceiling = 4
    const detail = `reached the ${ceiling}-round integration ceiling at ${ceiling} round(s) without ACCEPT; resuming a stopped run keeps this bound, and only a failed run's resume starts a fresh campaign`
    const report = await h.run()
    expect(report).toStartWith("failed: integration review did not close")
    expect(report).toContain(detail)
    expect(reviews).toBe(ceiling)
    expect(fixes).toBe(ceiling)
    const checkpoint = await loadCheckpoint(h.root, "0001-add-math-module")
    if (!checkpoint) {
      throw new Error("missing fixture checkpoint")
    }
    expect(checkpoint.integration).toMatchObject({ rounds: ceiling, stalled: 0 })
    expect(checkpoint.failureReason).toContain(detail)
    // A fresh invocation of the stopped run resumes the spent budget instead of resetting it.
    checkpoint.phase = "stopped"
    await saveCheckpoint(h.root, checkpoint)
    h.logs.length = 0
    const resumed = await h.run()
    expect(resumed).toContain(detail)
    expect(reviews).toBe(ceiling)
    expect(fixes).toBe(ceiling)
    expect(h.logs.some((line) => line.includes(`integration round ${ceiling + 1}`))).toBe(false)
    // The rerun failed again; resuming that failed run starts a fresh campaign of the same ceiling.
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.phase).toBe("failed")
    expect(await h.run()).toContain(detail)
    expect(reviews).toBe(2 * ceiling)
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.integration).toMatchObject({
      rounds: ceiling,
      amendmentAttempts: 0,
    })
  },
  FACTORY_TEST_TIMEOUT_MS,
)
