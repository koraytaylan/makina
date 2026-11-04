import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { PROVIDER_ID_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import {
  type BoundedReviewState,
  boundedFinalHandler,
  boundedReceipt,
  boundedReviewHandler,
  danglingReviewWorktrees,
  largeIntegrationHarness,
  scopedIntegrationActivity,
} from "./factoryE2eBoundedReview.ts"
import {
  BOUNDED_REVIEW_PREFIX,
  FACTORY_TEST_TIMEOUT_MS,
  INTEGRATION_SCOPE_ID,
  RUN_LOG,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"
import { required } from "./required.ts"

registerFactoryE2eHooks()

test(
  "fix batches keep one file's findings together and order files independently of locale",
  async () => {
    const fixPrompts: string[] = []
    const findings = [
      ...Array.from({ length: 7 }, (_, index) => ({
        title: `alpha-${index}`,
        severity: "blocker" as const,
        file: `src/alpha.ts:${index + 1}`,
      })),
      { title: "beta-first", severity: "blocker" as const, file: "src/beta.ts:1" },
      { title: "beta-second", severity: "blocker" as const, file: "src/beta.ts:2-4" },
    ]
    const h = await harness("grouped-fix-batches", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ ordinal }) => {
        if (ordinal === 1) {
          return verdictReply("REJECT", findings)
        }
        return verdictReply("ACCEPT")
      },
      integrationFix: async ({ prompt }) => {
        fixPrompts.push(prompt)
        await writeFile(
          join(checkoutOf(prompt), "docs", `batch-${fixPrompts.length}.md`),
          "batch fixed\n",
        )
        return "Fixed this finding batch."
      },
    })
    expect(await h.run()).toStartWith("completed:")
    expect(fixPrompts).toHaveLength(2)
    expect(fixPrompts[0]).toContain("alpha-6")
    expect(fixPrompts[0]).not.toContain("beta-first")
    expect(fixPrompts[1]).toContain("beta-first")
    expect(fixPrompts[1]).toContain("beta-second")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test.each(["accept", "final-reject", "invalid-scope", "mutate"])(
  "bounded integration review enforces full coverage, isolation and independent final acceptance: %s",
  async (mode) => {
    const state: BoundedReviewState = { scopes: [], finalReviews: 0, seeded: false }
    const h = await largeIntegrationHarness(
      `bounded-review-${mode}`,
      boundedReviewHandler(mode, state),
      undefined,
      boundedFinalHandler(mode, state),
    )
    const result = await h.run()
    expect(result).toStartWith((mode === "accept" && "completed:") || "failed: integration review")
    if (mode === "accept") {
      expect(state.scopes.length).toBeGreaterThan(2)
      expect(new Set(state.scopes).size).toBe(state.scopes.length)
      expect(state.finalReviews).toBeGreaterThanOrEqual(1)
      expect(h.api.maxConcurrentSessions).toBeGreaterThan(1)
      expect(scopedIntegrationActivity(h.api.activity)).toEqual({ batch: true, final: true })
      for (const entry of h.api.created.filter((created) =>
        String(created.title).startsWith("Architect: integration review"),
      )) {
        expect(entry.model).toEqual({ [PROVIDER_ID_KEY]: "test", id: "architect", variant: "max" })
      }
      expect(await gitOk(h.root, ["status", "--porcelain"])).toBe("")
    } else {
      expect(await revParse(h.root, "HEAD")).toBe(
        required(
          await loadCheckpoint(h.root, "0001-add-math-module"),
          "await loadCheckpoint h root 0001 add math module",
        ).base,
      )
      expect(await Bun.file(join(h.root, "docs", "large-collateral.md")).exists()).toBe(false)
      h.api.created.forEach((entry, index) => {
        if (String(entry.title).includes(" — batch ")) {
          expect(h.api.interrupted).toContain(`child-${index + 1}`)
        }
      })
      // Invalid scope delivery is retried on the unchanged head, never fixed blindly or
      // covered by a final review, so it fails closed on the exhausted verdict budget.
      if (mode === "final-reject") {
        expect(state.finalReviews).toBeGreaterThan(0)
      } else {
        expect(state.finalReviews).toBe(0)
      }
      if (mode === "invalid-scope") {
        expect(result).toContain("no valid independent verdict")
      }
    }
    expect(await danglingReviewWorktrees(h.root)).toEqual([])
    expect(h.logs.some((line) => line.startsWith(`${RUN_LOG}Integration review evidence:`))).toBe(
      true,
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "cooperative stop ends integration review at a batch boundary and resume reviews every scope afresh",
  async () => {
    let stopped = false
    let finals = 0
    const scopes: string[] = []
    const h = await largeIntegrationHarness("bounded-stop", async ({ prompt }) => {
      if (!prompt.startsWith(BOUNDED_REVIEW_PREFIX)) {
        return verdictReply("REJECT", [{ title: "missing collateral", severity: "major" }])
      }
      scopes.push(
        required(
          required(INTEGRATION_SCOPE_ID.exec(prompt), "INTEGRATION_SCOPE_ID exec prompt")[1],
          "INTEGRATION_SCOPE_ID exec prompt 1",
        ),
      )
      if (prompt.includes("; final cross-cutting review;")) {
        finals += 1
      }
      if (!stopped) {
        stopped = true
        await requestStop(h.root, "0001-add-math-module", "dashboard")
      }
      return boundedReceipt(prompt)
    })
    expect(await h.run()).toStartWith("stopped safely")
    expect(scopes.length).toBeGreaterThanOrEqual(1)
    expect(scopes.length).toBeLessThanOrEqual(h.config.concurrency)
    expect(finals).toBe(0)
    const first = required(scopes[0], "scopes 0")
    expect(await danglingReviewWorktrees(h.root)).toEqual([])
    expect(await h.run()).toStartWith("completed:")
    expect(scopes.length).toBeGreaterThan(2)
    expect(scopes.slice(1)).not.toContain(first)
    expect(finals).toBe(1)
    expect(await danglingReviewWorktrees(h.root)).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "permanent batch delivery failure retains its diagnostic, closes the role and never retries or lands partial coverage",
  async () => {
    const h = await largeIntegrationHarness("bounded-provider-failure", ({ prompt }) => {
      if (prompt.startsWith(BOUNDED_REVIEW_PREFIX)) {
        return boundedReceipt(prompt)
      }
      return verdictReply("REJECT", [
        { title: "missing integration collateral", severity: "major" },
      ])
    })
    const context = h.api.context.bind(h.api)
    const stub = spyOn(h.api, "context").mockImplementation(async (input) => {
      const messages = await context(input)
      if (
        h.api.promptsOf(input.sessionID).some((prompt) => prompt.startsWith(BOUNDED_REVIEW_PREFIX))
      ) {
        return [
          ...messages,
          {
            type: "idle",
            id: "permanent-batch-failure",
            outcome: "failed",
            error: {
              type: "provider.invalid-request",
              status: 413,
              message: "explicit provider rejection",
            },
          },
        ]
      }
      return messages
    })
    try {
      await expect(h.run()).rejects.toThrow("provider.invalid-request (HTTP 413)")
      const reviewPrompts = h.api.prompts.filter((prompt) =>
        prompt.startsWith(BOUNDED_REVIEW_PREFIX),
      )
      expect(reviewPrompts.length).toBeGreaterThanOrEqual(1)
      expect(reviewPrompts.length).toBeLessThanOrEqual(h.config.concurrency)
      expect(
        h.api.created.some((entry) => String(entry.title).includes("final cross-cutting")),
      ).toBe(false)
      h.api.created.forEach((entry, index) => {
        if (String(entry.title).includes(" — batch ")) {
          expect(h.api.interrupted).toContain(`child-${index + 1}`)
        }
      })
      expect(await revParse(h.root, "HEAD")).toBe(
        required(
          await loadCheckpoint(h.root, "0001-add-math-module"),
          "await loadCheckpoint h root 0001 add math module",
        ).base,
      )
      expect(await Bun.file(join(h.root, "docs", "large-collateral.md")).exists()).toBe(false)
      expect(await danglingReviewWorktrees(h.root)).toEqual([])
    } finally {
      stub.mockRestore()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)
