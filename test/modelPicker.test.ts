import { expect, test } from "bun:test"
import { INHERIT_MODEL, ROLE_LABELS, searchModelOptions } from "../src/modelPicker.ts"

const OPTIONS = [
  { title: "gpt-main", description: "OpenAI", category: "openai" },
  { title: "claude-fast", description: "Anthropic small", category: "anthropic" },
]

test("the picker search matches title, description or category regardless of case", () => {
  expect(searchModelOptions("  CLAUDE ", OPTIONS)).toEqual([OPTIONS[1]])
  expect(searchModelOptions("openai", OPTIONS)).toEqual([OPTIONS[0]])
  expect(searchModelOptions("small", OPTIONS)).toEqual([OPTIONS[1]])
  expect(searchModelOptions("", OPTIONS)).toEqual(OPTIONS)
  expect(searchModelOptions("absent", OPTIONS)).toEqual([])
})

test("the picker names every role and the inherit value", () => {
  expect(ROLE_LABELS.reviewer).toBe("Reviewer")
  expect(INHERIT_MODEL).toBe("inherit")
})
