import { expect, test } from "bun:test"
import { isPlainRecord } from "../src/record.ts"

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
