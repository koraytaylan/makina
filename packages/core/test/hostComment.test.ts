import { expect, test } from "bun:test"
import { HOST_COMMENT_MARK, isHostComment, markedComment } from "../src/hostComment.ts"

test("markedComment ends the text with a blank line and the mark, which isHostComment recognizes", () => {
  const marked = markedComment("Pushed the correction.")
  expect(marked).toBe(`Pushed the correction.\n\n${HOST_COMMENT_MARK}`)
  expect(isHostComment(marked)).toBe(true)
  expect(isHostComment(`${marked}\n`)).toBe(true)
})

test("isHostComment does not recognize a person's comment, even one quoting the mark mid-text", () => {
  expect(isHostComment("Please rename this.")).toBe(false)
  expect(isHostComment(`${HOST_COMMENT_MARK} is what makina writes, but this is mine`)).toBe(false)
})
