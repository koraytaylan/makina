import { expect, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { MAX_INTEGRATION_PACKET_BYTES } from "../src/integrationPacket.ts"
import {
  type CollectFindingsState,
  collectFindingsReview,
  type IncompleteReviewState,
  incompleteReviewHandler,
  largeIntegrationHarness,
} from "./factoryE2eBoundedReview.ts"
import {
  DEFAULT_INTEGRATION_REVIEW_ROUNDS,
  FACTORY_TEST_TIMEOUT_MS,
  FIX_EVIDENCE_MANIFEST,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  ACCEPT,
  checkoutOf,
  DEVELOP,
  finalVerdictReply,
  verdictReply,
} from "./factoryE2eScripts.ts"
import { required } from "./required.ts"

registerFactoryE2eHooks()

test(
  "one integration round scans early and late defect scopes before one fix, then re-verifies the entire new snapshot",
  async () => {
    const state: CollectFindingsState = { fixes: 0, scanned: 0, expected: 0, fixed: false }
    let finals = 0
    const h = await largeIntegrationHarness(
      "collect-all-findings",
      collectFindingsReview(state),
      async ({ prompt }) => {
        state.fixes += 1
        if (state.fixes === 1) {
          await writeFile(
            join(checkoutOf(prompt), "docs", "large-collateral.md"),
            "X".repeat(MAX_INTEGRATION_PACKET_BYTES * 2),
          )
        } else {
          expect(prompt).toContain("early defect")
          expect(prompt).toContain("late defect")
          expect(state.scanned).toBe(state.expected)
          expect(finals).toBe(0)
          state.fixed = true
          await writeFile(
            join(checkoutOf(prompt), "docs", "all-findings-fixed.md"),
            "both reported defects fixed\n",
          )
        }
        return "Fix complete; the host still owns proof and acceptance."
      },
      ({ prompt }) => {
        finals += 1
        return finalVerdictReply(prompt)
      },
    )
    h.config.integrationReviewIterations = DEFAULT_INTEGRATION_REVIEW_ROUNDS
    expect(await h.run()).toStartWith("completed:")
    expect(state.fixes).toBe(2)
    expect(finals).toBe(1)
    expect(await Bun.file(join(h.root, "docs", "all-findings-fixed.md")).text()).toContain(
      "both reported defects",
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an incomplete integration review sends only real findings to the fix and reviews its range again",
  async () => {
    const state: IncompleteReviewState = {
      phase: 0,
      invalidPending: false,
      fixes: [],
      rejudged: [],
    }
    const h = await largeIntegrationHarness(
      "incomplete-review",
      incompleteReviewHandler(state),
      async ({ prompt }) => {
        state.fixes.push(prompt)
        state.invalidPending = false
        if (state.fixes.length === 1) {
          await writeFile(
            join(checkoutOf(prompt), "docs", "large-collateral.md"),
            "X".repeat(MAX_INTEGRATION_PACKET_BYTES * 2),
          )
        } else {
          await writeFile(join(checkoutOf(prompt), "docs", "defect-fixed.md"), "fixed\n")
        }
        state.phase += 1
        return "Fix complete; the host still owns proof and acceptance."
      },
      ({ prompt }) => finalVerdictReply(prompt),
    )
    h.config.integrationReviewIterations = DEFAULT_INTEGRATION_REVIEW_ROUNDS
    expect(await h.run()).toStartWith("completed:")
    expect(state.fixes).toHaveLength(2)
    expect(state.fixes[1]).toContain("real defect")
    expect(state.fixes[1]).not.toContain("produced no valid verdict")
    // The incomplete review did not advance the reviewed head, so the next review covered its range again: the
    // unanswered material was judged again, under whatever batch label the byte partition now gives it, and accepted
    // unchanged batches were reused rather than judged.
    const unansweredStart = (state.unanswered?.material ?? "")
      .split("\n")
      .find((line) => line.trim() !== "")
    expect(unansweredStart).toBeDefined()
    expect(state.rejudged.some(({ material }) => material.includes(unansweredStart ?? ""))).toBe(
      true,
    )
    const batches = Number(state.rejudged[0]?.label.split("/")[1])
    expect(state.rejudged.length).toBeLessThan(batches)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "factory delivery bounds an oversized finding set while the architect can read every original obligation",
  async () => {
    let fixed = false
    const late = "very late failing obligation"
    const h = await harness("large-finding-delivery", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => {
        if (fixed) {
          return verdictReply("ACCEPT")
        }
        return JSON.stringify({
          verdict: "REJECT",
          findings: [
            {
              title: "large joint finding",
              severity: "major",
              note: "Z".repeat(MAX_INTEGRATION_PACKET_BYTES * 2) + late,
            },
          ],
        })
      },
      integrationFix: async ({ prompt }) => {
        expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(MAX_INTEGRATION_PACKET_BYTES)
        const manifest = await Bun.file(
          required(
            required(FIX_EVIDENCE_MANIFEST.exec(prompt), "FIX_EVIDENCE_MANIFEST exec prompt")[1],
            "FIX_EVIDENCE_MANIFEST exec prompt 1",
          ),
        ).json()
        const original = await Bun.file(manifest.original.file).text()
        expect(original).toContain(late)
        expect(original).toContain("add-math-functions")
        fixed = true
        await writeFile(
          join(checkoutOf(prompt), "docs", "aggregate-fixed.md"),
          "all obligations read and fixed\n",
        )
        return "Complete fix; fresh host gates and review required."
      },
    })
    expect(await h.run()).toStartWith("completed:")
    expect(fixed).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a terminal fixer failure is reported with, not replaced by, a failed evidence verification",
  async () => {
    const h = await harness("fixer-evidence-failure", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () =>
        JSON.stringify({
          verdict: "REJECT",
          findings: [
            {
              title: "large joint finding",
              severity: "major",
              note: "Z".repeat(MAX_INTEGRATION_PACKET_BYTES * 2),
            },
          ],
        }),
      integrationFix: async ({ prompt }) => {
        await rm(
          required(
            required(FIX_EVIDENCE_MANIFEST.exec(prompt), "FIX_EVIDENCE_MANIFEST exec prompt")[1],
            "FIX_EVIDENCE_MANIFEST exec prompt 1",
          ),
          { force: true },
        )
        throw new Error("fixer turn exploded")
      },
    })
    const report = await h.run().catch((error: unknown) => String(error))
    expect(report).toContain("fixer turn exploded")
    expect(report).toContain("review evidence verification also failed")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
