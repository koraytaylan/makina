import { describe, expect, test } from "bun:test"
import type { Finding } from "../src/types.ts"
import { parseVerdict } from "../src/verdict.ts"

const fencedVerdict = (payload: unknown): string => `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``

describe("finding evidence aliases", () => {
  test("keeps an evidence key as the finding note and prefers an explicit note", () => {
    const verdict = parseVerdict(
      fencedVerdict({
        verdict: "REJECT",
        findings: [
          { title: "aliased", evidence: "proof exits 1" },
          { title: "both", note: "explicit note", evidence: "ignored alias" },
        ],
      }),
    )
    expect(verdict?.findings.map((finding) => finding.note)).toEqual([
      "proof exits 1",
      "explicit note",
    ])
  })
})

describe("verdict parsing", () => {
  test("parses a plain fenced verdict", () => {
    const verdict = parseVerdict(fencedVerdict({ verdict: "ACCEPT", findings: [] }))
    expect(verdict).toEqual({ verdict: "ACCEPT", findings: [] })
  })

  test("takes the last valid block when prose contains earlier JSON", () => {
    const text = `I ran the Done when. The command printed \`${JSON.stringify({ ok: true })}\`. My verdict:\n\n${fencedVerdict({ verdict: "REJECT", findings: [{ title: "wrong", severity: "blocker", file: "src/a.rs:12" }] })}`
    const verdict = parseVerdict(text)
    expect(verdict?.verdict).toBe("REJECT")
    expect(verdict?.findings[0].severity).toBe("blocker")
  })

  test("skips a malformed final block and uses an earlier valid one", () => {
    const text = `verdict:\n\n${fencedVerdict({ verdict: "ACCEPT", findings: [] })}\n\nthen a broken { block with trailing text`
    const verdict = parseVerdict(text)
    expect(verdict?.verdict).toBe("ACCEPT")
  })

  test("null on no valid shape", () => {
    expect(parseVerdict("looks good to me!")).toBeNull()
    expect(parseVerdict('{"verdict": "MAYBE", "findings": []}')).toBeNull()
    expect(parseVerdict('{"other": true}')).toBeNull()
    expect(parseVerdict("")).toBeNull()
  })

  test("brace-like content inside strings does not break the scan", () => {
    const text = '{"verdict": "REJECT", "findings": [{"title": "uses { braces } in the title"}]}'
    const verdict = parseVerdict(text)
    expect(verdict?.verdict).toBe("REJECT")
    expect(verdict?.findings[0].title).toContain("{ braces }")
  })

  test("missing severity defaults to undefined, findings non-array to empty", () => {
    expect(parseVerdict('{"verdict": "ACCEPT"}')?.findings).toEqual([])
  })

  test("malformed findings fail closed", () => {
    expect(parseVerdict('{"verdict":"ACCEPT","findings":"invalid"}')).toBeNull()
    expect(parseVerdict('{"verdict":"REJECT","findings":[null]}')).toBeNull()
    expect(
      parseVerdict(
        `${fencedVerdict({ verdict: "ACCEPT", findings: [] })}\n{"verdict":"REJECT","findings":"invalid"}`,
      ),
    ).toBeNull()
  })

  test("prose quotes and unmatched closing braces do not hide a valid verdict", () => {
    expect(
      parseVerdict(
        `The command printed } and an unmatched " quote.\n${fencedVerdict({ verdict: "ACCEPT", findings: [] })}`,
      )?.verdict,
    ).toBe("ACCEPT")
  })
})

describe("verdict rejection with unresolved findings", () => {
  test("contradictory acceptance preserves all findings as a rejection", () => {
    const findings: Finding[] = [
      {
        title: "default-model documentation contradicts the shared resolver",
        severity: "minor",
        file: "docs/architecture.md:9",
        note: "the first declared setting takes precedence over the session model",
        fix: "document the resolver's actual precedence",
      },
      {
        title: "process-global slot test lacks serial isolation",
        severity: "minor",
        file: "src/model.rs:147",
        note: "the test acquires every process-global slot",
        fix: "serialize the test",
      },
    ]
    expect(parseVerdict(fencedVerdict({ verdict: "ACCEPT", findings }))).toEqual({
      verdict: "REJECT",
      findings,
    })
  })

  test("final findings override an earlier clean acceptance without approving the reply", () => {
    const findings = [{ title: "still broken" }]
    const text = `${fencedVerdict({ verdict: "ACCEPT", findings: [] })}\n${fencedVerdict({ verdict: "ACCEPT", findings })}`
    expect(parseVerdict(text)).toEqual({
      verdict: "REJECT",
      findings: [{ title: "still broken" }],
    })
    expect(parseVerdict(fencedVerdict({ verdict: "ACCEPT", findings: [null] }))).toBeNull()
  })
})
