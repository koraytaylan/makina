import { expect, test } from "bun:test"
import { answered } from "../src/itemReadingReader.ts"

/** Replies read in order, as a reader and its fresh replacement would give them. */
function replies(...texts: string[]): { ask: () => Promise<string>; asked: () => number } {
  let count = 0
  return {
    ask: () => {
      const text = texts[count] ?? "none"
      count += 1
      return Promise.resolve(text)
    },
    asked: () => count,
  }
}

/** A parse that accepts only the reply `ok`. */
function onlyOk(reply: string): string {
  if (reply !== "ok") {
    throw new Error(`refused: ${reply}`)
  }
  return reply
}

test("a reply that stays refused after a fresh reader fails when no way out is given", async () => {
  const reader = replies("bad", "worse")
  const causes: string[] = []
  await expect(answered(reader.ask, onlyOk, (cause) => causes.push(cause))).rejects.toThrow(
    "refused: worse",
  )
  expect(causes).toEqual(["refused: bad"])
  expect(reader.asked()).toBe(2)
})

test("a way out takes the place of the fresh reader's refused reply", async () => {
  const reader = replies("bad", "worse")
  const result = await answered(
    reader.ask,
    onlyOk,
    () => undefined,
    (cause) => `left out: ${cause}`,
  )
  expect(result).toBe("left out: refused: worse")
  expect(reader.asked()).toBe(2)
})

test("a way out is not used when the fresh reader's reply is read", async () => {
  const reader = replies("bad", "ok")
  const result = await answered(
    reader.ask,
    onlyOk,
    () => undefined,
    () => "unused",
  )
  expect(result).toBe("ok")
})

test("a reader that failed is never turned into a way out", async () => {
  const failing = (): Promise<string> => Promise.reject(new Error("session lost"))
  await expect(
    answered(
      failing,
      onlyOk,
      () => undefined,
      () => "left out",
    ),
  ).rejects.toThrow("session lost")
})
