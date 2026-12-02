/** The finding keys a reviewer reply may use instead of `title` and `note`, read without losing a rejection. */
import { describe, expect, test } from "bun:test"
import { parseVerdict } from "../src/verdict.ts"

const fencedVerdict = (payload: unknown): string => `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``

describe("finding evidence aliases", () => {
  test("keeps every evidence key as the finding note, the explicit note first", () => {
    const verdict = parseVerdict(
      fencedVerdict({
        verdict: "REJECT",
        findings: [
          { title: "aliased", evidence: "proof exits 1" },
          { title: "both", note: "explicit note", evidence: "proof output" },
          { title: "detailed", detail: "cause", evidence: "proof output" },
        ],
      }),
    )
    expect(verdict?.findings.map((finding) => finding.note)).toEqual([
      "proof exits 1",
      "explicit note\nproof output",
      "proof output\ncause",
    ])
  })

  test("a finding titled by summary still rejects, so the review is kept and never discarded", () => {
    const verdict = parseVerdict(
      fencedVerdict({
        verdict: "REJECT",
        findings: [
          { id: "F1", severity: "blocking", summary: "not resumable", detail: "proof throws" },
        ],
      }),
    )
    expect(verdict).toEqual({
      verdict: "REJECT",
      findings: [
        {
          title: "not resumable",
          severity: undefined,
          file: undefined,
          note: "proof throws",
          fix: undefined,
        },
      ],
    })
  })

  test("an ACCEPT carrying a summary-titled finding becomes a REJECT", () => {
    const verdict = parseVerdict(
      fencedVerdict({ verdict: "ACCEPT", findings: [{ summary: "a defect remains" }] }),
    )
    expect(verdict?.verdict).toBe("REJECT")
  })
})
