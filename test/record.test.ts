import { expect, test } from "bun:test"
import {
  isFiniteNumber,
  isNonNegativeSafeInteger,
  isOptionalString,
  isPlainRecord,
  isPositiveSafeInteger,
} from "../src/record.ts"

test.each([
  { value: {}, expected: true },
  { value: { key: 1 }, expected: true },
  { value: Object.create(null) as unknown, expected: true },
  { value: null, expected: false },
  { value: undefined, expected: false },
  { value: [], expected: false },
  { value: [{ key: 1 }], expected: false },
  { value: "object", expected: false },
  { value: 0, expected: false },
  { value: false, expected: false },
])("accepts %j only when it is a non-array object", ({ value, expected }) => {
  expect(isPlainRecord(value)).toBe(expected)
})

test.each([
  { value: 0, expected: true },
  { value: Number.MAX_SAFE_INTEGER, expected: true },
  { value: -1, expected: false },
  { value: 1.5, expected: false },
  { value: Number.MAX_SAFE_INTEGER + 1, expected: false },
  { value: Number.NaN, expected: false },
  { value: Number.POSITIVE_INFINITY, expected: false },
  { value: "1", expected: false },
  { value: undefined, expected: false },
])("accepts %j as a counter only when it is a safe non-negative integer", ({ value, expected }) => {
  expect(isNonNegativeSafeInteger(value)).toBe(expected)
})

test("accepts a count only when it is a safe positive integer", () => {
  for (const value of [1, 2, Number.MAX_SAFE_INTEGER]) {
    expect(isPositiveSafeInteger(value)).toBe(true)
  }
  const fraction = 0.5
  const unsafe = Number.MAX_SAFE_INTEGER + 2
  for (const value of [0, -1, 1 + fraction, unsafe, Number.NaN, "2", 2n, undefined]) {
    expect(isPositiveSafeInteger(value)).toBe(false)
  }
})

test.each([
  { value: 0, expected: true },
  { value: -1.5, expected: true },
  { value: Number.MAX_VALUE, expected: true },
  { value: Number.NaN, expected: false },
  { value: Number.POSITIVE_INFINITY, expected: false },
  { value: Number.NEGATIVE_INFINITY, expected: false },
  { value: "1", expected: false },
  { value: null, expected: false },
])("accepts %j as a timestamp only when it is a finite number", ({ value, expected }) => {
  expect(isFiniteNumber(value)).toBe(expected)
})

test.each([
  { value: undefined, expected: true },
  { value: "", expected: true },
  { value: "reason", expected: true },
  { value: null, expected: false },
  { value: 0, expected: false },
  { value: false, expected: false },
  { value: ["reason"], expected: false },
  { value: {}, expected: false },
])("accepts %j as an optional field only when it is absent or a string", ({ value, expected }) => {
  expect(isOptionalString(value)).toBe(expected)
})
