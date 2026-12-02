import { describe, expect, test } from "bun:test"
import { compareCodeUnits } from "../src/compare.ts"

describe("compareCodeUnits", () => {
  test("orders by UTF-16 code units rather than locale collation", () => {
    const values = ["b", "a", "B", "ä", "A", "a"]
    expect(values.toSorted(compareCodeUnits)).toEqual(["A", "B", "a", "a", "b", "ä"])
    expect(values.toSorted(compareCodeUnits)).toEqual(
      values.toSorted((left, right) => Number(left > right) - Number(left < right)),
    )
  })

  test("returns zero only for equal strings and is antisymmetric", () => {
    expect(compareCodeUnits("same", "same")).toBe(0)
    expect(compareCodeUnits("a", "b")).toBe(-1)
    expect(compareCodeUnits("b", "a")).toBe(1)
  })
})
