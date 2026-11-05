/** Review packets: the severity vocabulary, verdict contract and integration review and fix packets. */

import { describe, expect, test } from "bun:test"
import {
  integrationBriefPacket,
  integrationFinalReviewPacket,
  integrationFixPacket,
} from "../src/promptsIntegration.ts"
import { parseVerdict } from "../src/verdict.ts"
import { finding, instructions, packets, plan } from "./promptsFixture.ts"

const VERDICT_EXAMPLE = /```json\n([\s\S]*?)\n```/gu
const EMPTY_DIFF_FENCE = /```diff\s*```/u

test("every review packet names the full severity vocabulary from its single source", () => {
  for (const packet of [packets.task, packets.integration, packets.retry]) {
    expect(packet).toContain("severity (blocker, major, or minor)")
  }
})

test("integration fix passes and re-reviews render every finding field losslessly", () => {
  const bullet =
    "- [blocker] Criterion contradicts the frozen contract (docs/plans/0001-add-proof/ARCHITECTURE.md) — fix: Lower the INV-1 bound to the inner width — note: INV-1 bound exceeds the frame"
  expect(integrationFixPacket([finding], 1, "/repo", "code-mode")).toContain(bullet)
  const review = integrationBriefPacket({
    plan,
    worktree: "/repo",
    base: "base",
    head: "head",
    instructions,
    gatesOutput: "",
    toolCalling: "code-mode",
    previousFindings: [finding, { title: "Untitled severity" }],
  })
  expect(review).toContain(bullet)
  expect(review).toContain("- [major] Untitled severity")
})

test("integration reviews show a supplied diff and never an empty diff fence", () => {
  const withDiff = integrationBriefPacket({
    plan,
    worktree: "/repo",
    base: "base",
    head: "head",
    instructions,
    gatesOutput: "",
    toolCalling: "code-mode",
    diff: "+added line",
  })
  expect(withDiff).toContain("```diff\n+added line\n```")
  expect(withDiff).toContain("Inspect the files and supplied diff")
  const final = integrationFinalReviewPacket({
    plan,
    worktree: "/repo",
    base: "base",
    head: "head",
    instructions,
    gatesOutput: "",
    toolCalling: "code-mode",
  })
  expect(final).not.toMatch(EMPTY_DIFF_FENCE)
  expect(final).not.toContain("supplied diff")
  expect(final).toContain("No diff is attached on purpose; this is not an empty change set.")
  expect(final).toContain("git diff base..head")
})

test("the final integration review names minor findings as its only follow-up channel", () => {
  const final = integrationFinalReviewPacket({
    plan,
    worktree: "/repo",
    base: "base",
    head: "head",
    instructions,
    gatesOutput: "",
    toolCalling: "code-mode",
  })
  expect(final).toContain(
    'Report an unrelated pre-existing observation as a REJECT finding with severity "minor"',
  )
  expect(final).toContain("records an all-minor rejection as follow-ups in STATUS.md")
  expect(final).toContain(
    "report blocking (blocker/major) findings only for defects in the changed code",
  )
  expect(final).not.toContain("recorded follow-ups, not blockers")
})

test("integration review treats a recorded amendment as approved plan context", () => {
  expect(packets.integration).toContain(
    "- /repo/docs/plans/0001-add-proof/AUTHORIZATION.md (amendment authorization record; read when present)",
  )
  expect(packets.integration).toContain(
    "every amendment is recorded in AUTHORIZATION.md and committed by the host",
  )
  expect(integrationFixPacket([], 1, "/repo", "code-mode")).toContain(
    "Amendments recorded in the plan's AUTHORIZATION.md are approved context",
  )
  expect(packets.integration).toContain("supersedes the earlier criterion")
  expect(packets.integration).toContain("Do not report the existence of an amendment as a finding")
  expect(packets.integration).toContain(
    'add "planRecord": true to that finding and name the record file in its file key',
  )
})

describe("review verdict contract", () => {
  test.each(Object.entries(packets))("%s requires zero-findings acceptance", (_name, packet) => {
    expect(packet).toContain(
      'Use ACCEPT only when there are no unresolved findings, with exactly "findings": [].',
    )
    expect(packet).toContain("Every unresolved finding, including minor findings, requires REJECT.")
    expect(packet).toContain(
      "Do not attach advisory findings to ACCEPT or drop findings to obtain acceptance.",
    )
    expect(packet).toContain("Reply with ONLY one fenced json block, no other text.")
    expect(packet).toContain("file, note (the evidence), and fix")

    const examples = [...packet.matchAll(VERDICT_EXAMPLE)].map((match) => parseVerdict(match[1]))
    expect(examples.map((example) => example?.verdict)).toEqual(["ACCEPT", "REJECT"])
    expect(examples[0]?.findings).toEqual([])
    expect(examples[1]?.findings).toEqual([
      {
        title: "...",
        severity: "major",
        file: "path:line",
        note: "evidence",
        fix: "what would close it",
      },
    ])
  })

  test("format retry explicitly preserves unresolved findings", () => {
    expect(packets.retry).toContain("Correct the JSON shape without discarding unresolved findings")
    expect(packets.retry).toContain("if findings remain, the verdict must be REJECT.")
  })

  test.each([packets.task, packets.integration])(
    "reviews bound hours-long proofs and require checkout-specific test evidence",
    (packet) => {
      expect(packet).toContain("bounded, observable foreground command")
      expect(packet).toContain("including hours for approved soak tests")
      expect(packet).toContain("never use sleep-based polling")
      expect(packet).toContain("rather than accepting a zero-test success")
    },
  )

  test("ordinary reviewers remain restricted while integration architects can broaden diagnostics", () => {
    expect(packets.task).toContain("Raw shell execution is denied")
    expect(packets.task).toContain("reviewers consume host evidence")
    expect(packets.integration).toContain("Architect exemption")
    expect(packets.integration).toContain("do not rerun configured gates or full suites")
    expect(packets.integration).not.toContain("Raw shell execution is denied")
    expect(packets.integration).toContain("no plugin-imposed tool-permission restrictions apply")
  })
})
