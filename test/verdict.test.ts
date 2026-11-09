import { describe, expect, test } from "bun:test"
import { REVIEW_ID_KEY } from "../src/externalKeys.ts"
import { findingTouchesPlanRecord } from "../src/planAmendment.ts"
import type { Finding } from "../src/types.ts"
import { findingPath, parseVerdict, parseVerdictRecord } from "../src/verdict.ts"

const fencedVerdict = (payload: unknown): string => `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``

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

describe("ledger retirements in a verdict", () => {
  test("a verdict names the ledger entries it resolved", () => {
    const verdict = parseVerdict(
      fencedVerdict({
        verdict: "REJECT",
        findings: [{ title: "still open" }],
        resolved: ["L1", "L2"],
      }),
    )
    expect(verdict?.resolved).toEqual(["L1", "L2"])
  })

  test("an off-schema resolved list fails closed", () => {
    expect(parseVerdict('{"verdict":"REJECT","findings":[],"resolved":"L1"}')).toBeNull()
    expect(parseVerdict('{"verdict":"REJECT","findings":[],"resolved":[1]}')).toBeNull()
    expect(parseVerdict('{"verdict":"REJECT","findings":[],"resolved":[""]}')).toBeNull()
  })
})

describe("malformed authoritative verdicts", () => {
  test("a balanced but unparseable final verdict fails closed over an earlier ACCEPT", () => {
    const text = `${fencedVerdict({ verdict: "ACCEPT", findings: [] })}\n\nFinal decision:\n\n\`\`\`json\n{"verdict":"REJECT","findings":[{"title":"x",}]}\n\`\`\``
    expect(parseVerdict(text)).toBeNull()
    expect(parseVerdictRecord(text)).toBeNull()
  })

  test("a nested final REJECT fails closed over an earlier quoted ACCEPT example", () => {
    const text =
      'Example: {"verdict":"ACCEPT","findings":[]}\nFinal: {"review":{"verdict":"REJECT","findings":[{"title":"x"}]}}'
    expect(parseVerdict(text)).toBeNull()
    expect(parseVerdictRecord(text)).toBeNull()
  })

  test("a nested final ACCEPT is not a recognized verdict and fails closed", () => {
    const text = `${fencedVerdict({ verdict: "ACCEPT", findings: [] })}\n${fencedVerdict({ review: { verdict: "ACCEPT" } })}`
    expect(parseVerdict(text)).toBeNull()
  })

  test("unrelated parseable JSON after a verdict is skipped", () => {
    const text = `${fencedVerdict({ verdict: "ACCEPT", findings: [] })}\n\nlog: {"status": 1, "note": "verdict"}`
    expect(parseVerdict(text)?.verdict).toBe("ACCEPT")
  })

  test("unrelated unparseable JSON after a verdict is skipped", () => {
    const text = `${fencedVerdict({ verdict: "ACCEPT", findings: [] })}\n\nlog: {"status": 1,}`
    expect(parseVerdict(text)?.verdict).toBe("ACCEPT")
  })
})

describe("ambiguous replies fail closed", () => {
  test.each([
    { name: "an earlier REJECT", earlier: { verdict: "REJECT", findings: [] } },
    {
      name: "earlier findings",
      earlier: { verdict: "REJECT", findings: [{ title: "unresolved defect" }] },
    },
    { name: "an earlier invalid object with findings", earlier: { findings: [{ title: "x" }] } },
    { name: "an earlier nested REJECT", earlier: { review: { verdict: "REJECT" } } },
    { name: "earlier nested findings", earlier: [{ result: { findings: [{ title: "x" }] } }] },
  ])("a later ACCEPT never overrides $name", ({ earlier }) => {
    const text = `${fencedVerdict(earlier)}\n\nFinal:\n${fencedVerdict({ verdict: "ACCEPT", findings: [] })}`
    expect(parseVerdict(text)).toBeNull()
    expect(parseVerdictRecord(text)).toBeNull()
  })

  test.each([
    { name: "later findings", later: { findings: [{ title: "x" }] } },
    { name: "later nested findings", later: [{ result: { findings: [{ title: "x" }] } }] },
  ])("an ACCEPT followed by $name fails closed", ({ later }) => {
    const text = `${fencedVerdict({ verdict: "ACCEPT", findings: [] })}\nAdditional findings: ${JSON.stringify(later)}`
    expect(parseVerdict(text)).toBeNull()
    expect(parseVerdictRecord(text)).toBeNull()
  })

  test("a malformed earlier REJECT block is not overridden by a later ACCEPT", () => {
    const text =
      'First draft: {"verdict":"REJECT","findings":[{"title":"x",}]}\nFinal: {"verdict":"ACCEPT","findings":[]}'
    expect(parseVerdict(text)).toBeNull()
    expect(parseVerdictRecord(text)).toBeNull()
    const findingsOnly = 'Draft: {"findings":[{"title":"x",}]}\nFinal: {"verdict":"ACCEPT"}'
    expect(parseVerdict(findingsOnly)).toBeNull()
  })

  test.each([{ extra: { findings: [{ title: "t" }] } }, { review: { verdict: "REJECT" } }])(
    "an ACCEPT nesting a rejection signal in its own object fails closed (%j)",
    (nested) => {
      const text = JSON.stringify({ verdict: "ACCEPT", findings: [], ...nested })
      expect(parseVerdict(text)).toBeNull()
      expect(parseVerdictRecord(text)).toBeNull()
    },
  )

  test("an earlier ACCEPT still gives way to a later REJECT", () => {
    const findings = [{ title: "regression" }]
    const text = `${fencedVerdict({ verdict: "ACCEPT", findings: [] })}\n${fencedVerdict({ verdict: "REJECT", findings })}`
    expect(parseVerdict(text)).toEqual({ verdict: "REJECT", findings })
  })

  test.each([
    '\n{"verdict":',
    '\n{"verdict": "REJECT", "findings": [',
    '\n{"verdict":\n{"note": "balanced but nested"}',
  ])("a trailing unbalanced verdict fragment fails closed over a complete ACCEPT (%j)", (tail) => {
    const text = `${fencedVerdict({ verdict: "ACCEPT", findings: [], [REVIEW_ID_KEY]: "b1", summary: "ok" })}${tail}`
    expect(parseVerdict(text)).toBeNull()
    expect(parseVerdictRecord(text)).toBeNull()
  })

  test("prose after a complete verdict without a verdict key keeps it", () => {
    const text = `${fencedVerdict({ verdict: "ACCEPT", findings: [] })}\nAll checks passed {stray brace`
    expect(parseVerdict(text)?.verdict).toBe("ACCEPT")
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

describe("reviewer severity normalization", () => {
  test("escalating synonyms map up and unknown or low values stay unset, therefore blocking", () => {
    const labels = ["critical", "High", "medium", " BLOCKER ", "Minor", "low", "urgent", true]
    const verdict = parseVerdict(
      fencedVerdict({
        verdict: "REJECT",
        findings: labels.map((severity, index) => ({ title: `f${index}`, severity })),
      }),
    )
    expect(verdict?.findings.map((finding) => finding.severity)).toEqual([
      "blocker",
      "blocker",
      "major",
      "blocker",
      "minor",
      undefined,
      undefined,
      undefined,
    ])
  })

  test("inherited object keys are not treated as severities", () => {
    const verdict = parseVerdict(
      fencedVerdict({ verdict: "REJECT", findings: [{ title: "proto", severity: "constructor" }] }),
    )
    expect(verdict?.findings[0].severity).toBeUndefined()
  })
})

describe("authoritative verdict record", () => {
  test("returns the same verdict as parseVerdict with its parsed receipt fields", () => {
    const text = `example ${JSON.stringify({ verdict: "ACCEPT", findings: [] })}\n${fencedVerdict({ verdict: "ACCEPT", findings: [], [REVIEW_ID_KEY]: "b1", summary: "ok" })}`
    const record = parseVerdictRecord(text)
    expect(record?.verdict).toEqual(parseVerdict(text) ?? undefined)
    expect(record?.raw).toMatchObject({ [REVIEW_ID_KEY]: "b1", summary: "ok" })
  })

  test("an invalid authoritative verdict yields no record", () => {
    const text = `${fencedVerdict({ verdict: "ACCEPT", findings: [] })}\n${fencedVerdict({ verdict: "MAYBE" })}`
    expect(parseVerdictRecord(text)).toBeNull()
    expect(parseVerdict(text)).toBeNull()
  })
})

test("a finding path drops its locator and normalizes one spelling per file", () => {
  const path = (file: string) => findingPath({ title: "issue", file })
  expect(path(" ./src//a.ts:12:4 ")).toBe("src/a.ts")
  expect(path(".\\src\\a.ts:12-20")).toBe("src/a.ts")
  expect(path("././src/a.ts")).toBe("src/a.ts")
  expect(path("src/a.ts")).toBe("src/a.ts")
  expect(findingPath({ title: "issue" })).toBe("")
})

test("a finding path collapses inner dot segments but keeps empty and trailing-slash spellings", () => {
  const path = (file: string) => findingPath({ title: "issue", file })
  expect(path("src/a/../b.ts:3")).toBe("src/b.ts")
  expect(path("docs/plans/./0001-x/PLAN.md")).toBe("docs/plans/0001-x/PLAN.md")
  expect(path("src\\a\\..\\b.ts")).toBe("src/b.ts")
  expect(path("../outside.ts")).toBe("../outside.ts")
  expect(path("docs/plans/0001-x/")).toBe("docs/plans/0001-x/")
  expect(path("  ")).toBe("")
  expect(path(".")).toBe("")
  expect(path("./")).toBe("")
})

test("a protected plan record finding spelled with inner dot segments is still detected", () => {
  const plan = "docs/plans/0001-x"
  expect(
    findingTouchesPlanRecord({ title: "issue", file: "docs/plans/./0001-x/PLAN.md" }, plan),
  ).toBe(true)
  expect(
    findingTouchesPlanRecord(
      { title: "issue", file: "docs/plans/0001-x/../0001-x/STATUS.md:4" },
      plan,
    ),
  ).toBe(true)
  expect(
    findingTouchesPlanRecord({ title: "issue", file: "docs/plans/0001-x/../0002-y/PLAN.md" }, plan),
  ).toBe(false)
})
