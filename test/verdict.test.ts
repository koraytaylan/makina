import { describe, expect, test } from "bun:test"
import { parseVerdict } from "../src/verdict.ts"

describe("verdict parsing", () => {
  test("parses a plain fenced verdict", () => {
    const verdict = parseVerdict('```json\n{"verdict": "ACCEPT", "findings": []}\n```')
    expect(verdict).toEqual({ verdict: "ACCEPT", findings: [] })
  })

  test("takes the last valid block when prose contains earlier JSON", () => {
    const text = 'I ran the Done when. The command printed `{"ok": true}`. My verdict:\n\n```json\n{"verdict": "REJECT", "findings": [{"title": "wrong", "severity": "blocker", "file": "src/a.rs:12"}]}\n```'
    const verdict = parseVerdict(text)
    expect(verdict?.verdict).toBe("REJECT")
    expect(verdict?.findings[0].severity).toBe("blocker")
  })

  test("skips a malformed final block and uses an earlier valid one", () => {
    const text = 'verdict:\n\n```json\n{"verdict": "ACCEPT", "findings": []}\n```\n\nthen a broken { block with trailing text'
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
})