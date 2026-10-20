/**
 * Unit tests for canonical plan numbering: formatting, parsing, numeric argument
 * matching, and allocation of the next free number under docs/plans/.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  existingPlans,
  formatPlanNumber,
  matchesPlanNumber,
  nextPlanNumber,
  parsePlanNumber,
} from "../src/planNumbers.ts"

/** Largest number a four-digit plan prefix can carry. */
const MAX_PLAN_NUMBER = 9999
/** The answer-numbered fixture whose canonical prefix is `0042`. */
const ANSWER_PLAN_NUMBER = 42
/** A fractional value no plan number can take. */
const FRACTIONAL = 1.5
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("plan number formatting and matching", () => {
  test("next number is max+1, zero-padded", () => {
    expect(nextPlanNumber([])).toBe("0001")
    expect(nextPlanNumber(["0001-a", "0003-c"])).toBe("0004")
    // Names without a canonical prefix count as zero.
    expect(nextPlanNumber(["notes", "0002-b"])).toBe("0003")
  })

  test("the four-digit ceiling refuses instead of producing an unmatchable name", () => {
    expect(nextPlanNumber(["9998-x"])).toBe("9999")
    expect(() => nextPlanNumber(["0001-a", "9999-x"])).toThrow("plan number 10000 exceeds 9999")
  })

  test("formatPlanNumber pads valid numbers and refuses anything outside 1..9999", () => {
    expect(formatPlanNumber(1)).toBe("0001")
    expect(formatPlanNumber(MAX_PLAN_NUMBER)).toBe("9999")
    for (const invalid of [
      0,
      -1,
      FRACTIONAL,
      MAX_PLAN_NUMBER + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ])
      expect(() => formatPlanNumber(invalid)).toThrow(
        `refused: plan number ${invalid} exceeds 9999`,
      )
  })

  test("parsePlanNumber reads only a canonical NNNN- prefix", () => {
    expect(parsePlanNumber("0042-answer")).toBe(ANSWER_PLAN_NUMBER)
    expect(parsePlanNumber("0042")).toBeUndefined()
    expect(parsePlanNumber("042-short")).toBeUndefined()
    expect(parsePlanNumber("00a2-hex")).toBeUndefined()
    expect(parsePlanNumber("slug")).toBeUndefined()
  })

  test("matchesPlanNumber selects by decimal number, never by name prefix", () => {
    expect(matchesPlanNumber("0004-add-math", "4")).toBe(true)
    expect(matchesPlanNumber("0004-add-math", "0004")).toBe(true)
    expect(matchesPlanNumber("0004-add-math", "00004")).toBe(false)
    expect(matchesPlanNumber("0004-add-math", "5")).toBe(false)
    expect(matchesPlanNumber("0001-auth-core", "0001-auth")).toBe(false)
  })
})

describe("plan directory listing", () => {
  test("a missing plans directory has no plans, but an unreadable one fails closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "makina-plan-numbers-"))
    roots.push(root)
    expect(await existingPlans(root)).toEqual([])
    await mkdir(join(root, "docs"))
    await writeFile(join(root, "docs", "plans"), "not a directory")
    await expect(existingPlans(root)).rejects.toThrow("ENOTDIR")
  })

  test("existingPlans lists only canonical plan directories, sorted", async () => {
    const root = await mkdtemp(join(tmpdir(), "makina-plan-numbers-"))
    roots.push(root)
    await Promise.all(
      ["0002-second", "0001-first", "notes", "README.md"].map((name) =>
        mkdir(join(root, "docs", "plans", name), { recursive: true }),
      ),
    )
    expect(await existingPlans(root)).toEqual(["0001-first", "0002-second"])
  })
})
