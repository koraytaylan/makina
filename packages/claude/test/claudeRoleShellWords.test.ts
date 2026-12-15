import { describe, expect, test } from "bun:test"
import { sh } from "@makina/core/test/execution.ts"
import { UNKNOWN } from "../src/roleShellAnsi.ts"
import { REDIRECTION_MARK } from "../src/roleShellBounds.ts"
import { shellNormalisedReadings, shellNormalisedTexts } from "../src/roleShellWords.ts"

/** The first character whose UTF-8 encoding starts with a byte of five low zero bits, which `\c` reads as a NUL. */
const NUL_LEAD_CODE_POINT = 0x8_00
const NUL_LEAD_CHARACTER = String.fromCodePoint(NUL_LEAD_CODE_POINT)
/** A character past ASCII whose first byte `\c` reads as a control character, leaving a byte that is no text. */
const OTHER_LEAD_CODE_POINT = 0xe9
const OTHER_LEAD_CHARACTER = String.fromCodePoint(OTHER_LEAD_CODE_POINT)

/** One word of a command: an ANSI-C quote holding `-` and `body`, with plain text on both sides. */
function quoted(body: string): string {
  return `a$'-${body}'z`
}

/** The screen's readings of one word, read in a directory and an environment that expand nothing in it. */
function readings(word: string): readonly string[] {
  return shellNormalisedTexts(word, import.meta.dir, {})
}

/** Quote bodies both readings read alike, with the text bash keeps of the word. */
const AGREED_READINGS: readonly [string, string][] = [
  ["\\0e", "a-z"],
  ["\\00e", "a-z"],
  ["\\000e", "a-z"],
  ["\\0000e", "a-z"],
  ["\\400e", "a-z"],
  ["\\x0-e", "a-z"],
  ["\\x00e", "a-z"],
  ["\\x{}e", "a-z"],
  ["\\x{0}e", "a-z"],
  ["\\x{100}e", "a-z"],
  ["\\x{zz}e", "a-z"],
  ["\\c@e", "a-z"],
  ["\\c`e", "a-z"],
  ["\\c e", "a-z"],
  [`\\c${NUL_LEAD_CHARACTER}e`, "a-z"],
  ["\\0e\\'f", "a-z"],
  ["\\0e'y$'x\\0e", "a-yxz"],
  ["\\cAe", "a-\x01ez"],
  ["\\c\\'e", "a-\x1c'ez"],
  ["\\x41-", "a-A-z"],
  ["\\x{41}Z", "a-AZz"],
  ["\\x{0041", "a-Az"],
  ["\\x4Z", "a-\x04Zz"],
  ["\\xZ", "a-\\xZz"],
  ["\\101-", "a-A-z"],
  ["\\1011", "a-A1z"],
  ["\\541", "a-az"],
  ["\\uZ", "a-\\uZz"],
  ["\\qe", "a-\\qez"],
  ["\\n\\'\\\\", "a-\n'\\z"],
]

/** Quote bodies the two readings read otherwise: a bash from 4.2 on first, then bash 3.2. */
const SPLIT_READINGS: readonly [string, string, string][] = [
  ["\\u0000e", "a-z", "a-\\u0000ez"],
  ["\\u0-e", "a-z", "a-\\u0-ez"],
  ["\\U00000000-", "a-z", "a-\\U00000000-z"],
  ["\\U0-e", "a-z", "a-\\U0-ez"],
  ["\\u0041-", "a-A-z", "a-\\u0041-z"],
  ["\\c\\\\0e", "a-\x1c0ez", "a-\x1cz"],
  ["\\c?e", "a-\x7fez", "a-\x1fez"],
  ["\\c", "a-\\cz", "a-\\z"],
]

describe("an ANSI-C quote is read as bash reads it", () => {
  test.each(AGREED_READINGS)("%j has one reading", (body, text) => {
    expect(readings(quoted(body))).toEqual([text])
  })

  test.each(SPLIT_READINGS)(
    "%j has the reading of a current bash and that of bash 3.2",
    (body, current, legacy) => {
      expect(readings(quoted(body))).toEqual([current, legacy])
    },
  )

  test.each([...AGREED_READINGS, ...SPLIT_READINGS].map(([body]) => body))(
    "this system's bash reads %j as one of the screen's readings",
    async (body) => {
      const word = quoted(body)
      const { code, output } = await sh(import.meta.dir, `printf %s ${word}`)
      expect(code).toBe(0)
      expect(readings(word).map((text) => `${text}\n`)).toContain(output)
    },
  )

  test("a control escape of a character past ASCII, whose other bytes are no text, reads as unknown", () => {
    expect(readings(quoted(`\\c${OTHER_LEAD_CHARACTER}e`))).toEqual([`a-${UNKNOWN}ez`])
  })

  test("a quote the command never closes is read to the command's end", () => {
    expect(readings("a$'-\\0e")).toEqual(["a-"])
    expect(readings("a$'-\\")).toEqual(["a-\\"])
  })
})

describe("heredocs and unquoted wildcard tracking", () => {
  test("heredocs skip quotes and redirections in the body while restoring command boundaries afterwards", () => {
    const command = "cat <<'EOF'\ndon't redirect > secret\nEOF\ncat > after.txt"
    const [text] = readings(command)
    expect(text).toBeDefined()
    expect(text).toContain("after.txt")
    // Only the redirection outside the heredoc emits REDIRECTION_MARK.
    const marks = (text ?? "").split(REDIRECTION_MARK).length - 1
    expect(marks).toBe(1)
  })

  test("shellNormalisedReadings marks only tokens with unquoted wildcards as globWords", () => {
    const [reading] = shellNormalisedReadings(
      "ls src/*.ts 'literal/*.ts' \"other/[a].ts\" \\*.md",
      import.meta.dir,
      {},
    )
    expect(reading?.globWords.has("src/*.ts")).toBe(true)
    expect(reading?.globWords.has("literal/*.ts")).toBe(false)
    expect(reading?.globWords.has("other/[a].ts")).toBe(false)
    expect(reading?.globWords.has("*.md")).toBe(false)
  })
})
