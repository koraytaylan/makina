/** Review packets: the severity vocabulary and the verdict contract. */

import { describe, expect, test } from "bun:test"
import { reviewBriefPacket } from "../src/promptsIntegration.ts"
import { parseVerdict } from "../src/verdict.ts"
import { instructions, packets, plan, task } from "./promptsFixture.ts"

const VERDICT_EXAMPLE = /```json\n(?<body>[\s\S]*?)\n```/gu
const _EMPTY_DIFF_FENCE = /```diff\s*```/u

test("every review packet names the full severity vocabulary from its single source", () => {
  for (const packet of [packets.task, packets.retry]) {
    expect(packet).toContain("severity (blocker, major, or minor)")
  }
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

    const examples = [...packet.matchAll(VERDICT_EXAMPLE)].map((match) =>
      parseVerdict(match.groups?.body ?? ""),
    )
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

  test("reviews bound hours-long proofs and require checkout-specific test evidence", () => {
    expect(packets.task).toContain("bounded, observable foreground command")
    expect(packets.task).toContain("including hours for approved soak tests")
    expect(packets.task).toContain("never use sleep-based polling")
    expect(packets.task).toContain("rather than accepting a zero-test success")
  })

  test("ordinary reviewers remain restricted", () => {
    expect(packets.task).toContain("Raw shell execution is denied")
    expect(packets.task).toContain("reviewers consume host evidence")
  })
})

test("a later round's packet names the change it judges, not the whole diff", () => {
  const packet = (changesOnly?: boolean) =>
    reviewBriefPacket({
      plan,
      task,
      diff: "+changed line",
      instructions,
      root: "/repo",
      toolCalling: "code-mode",
      ...(changesOnly !== undefined && { changesOnly }),
    })
  expect(packet(true)).toContain("# Changes since the rejected snapshot under review")
  expect(packet(true)).not.toContain("# Diff under review")
  expect(packet(false)).toContain("# Diff under review")
  expect(packet()).toContain("# Diff under review")
})
