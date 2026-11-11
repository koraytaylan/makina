import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { REVIEW_ID_KEY } from "../src/externalKeys.ts"
import { MAX_INTEGRATION_PACKET_BYTES } from "../src/integrationPacket.ts"
import { sh } from "./execution.ts"
import type { ScriptHandler } from "./factoryE2eFakeSession.ts"
import {
  BOUNDED_BATCH_NUMBER,
  BOUNDED_REVIEW_PREFIX,
  INTEGRATION_SCOPE_ID,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  ACCEPT,
  checkoutOf,
  DEVELOP,
  finalVerdictReply,
  verdictReply,
} from "./factoryE2eScripts.ts"

/** The material between a batch prompt's review-material tags. */
const REVIEW_MATERIAL = /<review-material>\n([\s\S]*?)\n<\/review-material>/u

/** The review material a batch prompt carries. */
function batchMaterial(prompt: string): string {
  return REVIEW_MATERIAL.exec(prompt)?.[1] ?? ""
}

export async function largeIntegrationHarness(
  name: string,
  integration: ScriptHandler,
  integrationFix?: ScriptHandler,
  finalIntegration?: ScriptHandler,
) {
  const h = await harness(name, "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration,
    finalIntegration,
    integrationFix:
      integrationFix ??
      (async ({ prompt }) => {
        await writeFile(
          join(checkoutOf(prompt), "docs", "large-collateral.md"),
          "Cross-cutting collateral changes must remain reviewed.\n" +
            "X".repeat(MAX_INTEGRATION_PACKET_BYTES * 2),
        )
        return "Integration fix written; host must independently verify and review."
      }),
  })
  h.config.integrationReviewIterations = 2
  h.config.models.architect = "test/architect#max"
  h.config.models.reviewer = "test/reviewer#max"
  return h
}

export function boundedReceipt(prompt: string) {
  return JSON.stringify({
    verdict: "ACCEPT",
    findings: [],
    [REVIEW_ID_KEY]: INTEGRATION_SCOPE_ID.exec(prompt)?.[1],
    summary:
      "Reviewed concrete math module and collateral changes against INV-1/INV-2, caller boundaries and host gate evidence.",
  })
}

export interface BoundedReviewState {
  scopes: string[]
  finalReviews: number
  seeded: boolean
}

export function boundedReviewHandler(mode: string, state: BoundedReviewState): ScriptHandler {
  return async ({ prompt }) => {
    if (!isBoundedReviewPrompt(prompt)) {
      return missingCollateralReview()
    }
    assertBoundedPacket(prompt)
    const seeded = seedFinalIfNeeded(mode, state, prompt)
    if (seeded) {
      return seeded
    }
    if (mode === "mutate") {
      await writeFile(
        join(checkoutOf(prompt), "src", "collateral-mutation.ts"),
        "unexpected review edit\n",
      )
    }
    return boundedReviewDecision(mode, state, prompt)
  }
}

export function isBoundedReviewPrompt(prompt: string): boolean {
  return (
    prompt.startsWith(BOUNDED_REVIEW_PREFIX) ||
    prompt.startsWith("Your reply was not a valid verdict")
  )
}

export function missingCollateralReview(): string {
  return verdictReply("REJECT", [{ title: "missing integration collateral", severity: "major" }])
}

export function assertBoundedPacket(prompt: string): void {
  if (Buffer.byteLength(prompt) > MAX_INTEGRATION_PACKET_BYTES) {
    throw new Error("bounded review packet exceeded its transport envelope")
  }
}

export function seedFinalIfNeeded(
  mode: string,
  state: BoundedReviewState,
  prompt: string,
): string | undefined {
  if (!prompt.includes("; final cross-cutting review;")) {
    return undefined
  }
  state.finalReviews += 1
  if (mode !== "final-reject" || state.seeded) {
    return undefined
  }
  state.seeded = true
  return verdictReply("REJECT", [{ title: "seed a fix before final review", severity: "major" }])
}

export function boundedReviewDecision(
  mode: string,
  state: BoundedReviewState,
  prompt: string,
): string {
  state.scopes.push(INTEGRATION_SCOPE_ID.exec(prompt)?.[1] ?? "format-retry")
  if (mode === "invalid-scope") {
    return verdictReply("ACCEPT")
  }
  return boundedReceipt(prompt)
}

export function boundedFinalHandler(mode: string, state: BoundedReviewState): ScriptHandler {
  return ({ prompt }) => {
    state.finalReviews += 1
    if (mode === "final-reject") {
      return finalVerdictReply(prompt, "REJECT", [
        { title: "joint invariant violates a cross-batch consumer", severity: "major" },
      ])
    }
    if (mode === "invalid-scope") {
      return verdictReply("ACCEPT")
    }
    return finalVerdictReply(prompt)
  }
}

export interface CollectFindingsState {
  fixes: number
  scanned: number
  expected: number
  fixed: boolean
}

export function collectFindingsReview(state: CollectFindingsState): ScriptHandler {
  return ({ prompt }) => {
    if (!prompt.startsWith(BOUNDED_REVIEW_PREFIX)) {
      return seedOrAcceptReview(prompt, state)
    }
    const batch = BOUNDED_BATCH_NUMBER.exec(prompt)
    if (!batch) {
      return boundedReceipt(prompt)
    }
    const index = Number(batch[1])
    state.expected = Number(batch[2])
    if (state.fixed) {
      return boundedReceipt(prompt)
    }
    state.scanned += 1
    if (index !== 1 && index !== state.expected) {
      return boundedReceipt(prompt)
    }
    let choice9: "early defect" | "late defect"
    if (index === 1) {
      choice9 = "early defect"
    } else {
      choice9 = "late defect"
    }
    return verdictReply("REJECT", [{ title: choice9, severity: "major" }])
  }
}

export function seedOrAcceptReview(prompt: string, state: CollectFindingsState): string {
  if (prompt.startsWith("You are the integration reviewer for plan ") && state.fixes > 0) {
    return verdictReply("ACCEPT")
  }
  return verdictReply("REJECT", [{ title: "seed full review", severity: "major" }])
}

export function scopedIntegrationActivity(activity: Record<string, unknown>[]) {
  return {
    batch: activity.some(
      (entry) => String(entry.text).includes("batch 1/") && String(entry.text).includes("ACCEPT"),
    ),
    final: activity.some((entry) =>
      String(entry.text).includes("final cross-cutting review: ACCEPT"),
    ),
  }
}

export async function danglingReviewWorktrees(root: string): Promise<string[]> {
  const listing = await sh(root, "git worktree list --porcelain")
  return listing.output
    .split("\n")
    .filter((line) => line.startsWith("worktree ") && line.includes("/lifecycle"))
}

/** One batch a bounded review judged: its `k/n` label and the review material it covered. */
export interface JudgedBatch {
  readonly label: string
  readonly material: string
}

export interface IncompleteReviewState {
  phase: number
  invalidPending: boolean
  fixes: string[]
  /** Batches the review after the second fix judged rather than reused. */
  rejudged: JudgedBatch[]
  /** The batch phase 1 left without a verdict. Batches are cut by bytes, so a later review may label it differently. */
  unanswered?: JudgedBatch
}

/** Phase 1 rejects batch 1 and delivers no verdict for the last batch; later phases accept. */
export function incompleteReviewHandler(state: IncompleteReviewState): ScriptHandler {
  return ({ prompt }) => {
    if (!prompt.startsWith(BOUNDED_REVIEW_PREFIX)) {
      if (state.invalidPending) {
        return "still not a verdict"
      }
      return verdictReply("REJECT", [{ title: "seed full review", severity: "major" }])
    }
    const batch = BOUNDED_BATCH_NUMBER.exec(prompt)
    if (!batch) {
      return boundedReceipt(prompt)
    }
    if (state.phase === 2) {
      state.rejudged.push({ label: `${batch[1]}/${batch[2]}`, material: batchMaterial(prompt) })
    }
    if (state.phase !== 1) {
      return boundedReceipt(prompt)
    }
    if (batch[1] === "1") {
      return verdictReply("REJECT", [{ title: "real defect", severity: "major" }])
    }
    if (batch[1] === batch[2]) {
      state.invalidPending = true
      state.unanswered = { label: `${batch[1]}/${batch[2]}`, material: batchMaterial(prompt) }
      return "not a verdict"
    }
    return boundedReceipt(prompt)
  }
}
