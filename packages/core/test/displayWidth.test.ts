import { describe, expect, test } from "bun:test"
import { runInNewContext } from "node:vm"
import { displayWidth, truncateLabel } from "../src/displayWidth.ts"

const SAMPLES = [
  "",
  "plain",
  "…",
  "漢字",
  "한국",
  "Ａｂ",
  "e\u0301",
  "😀",
  "A😀B",
  "❤️",
  "a\u200Bb",
  "x\ty",
]
const EXPORT_LIST = /export \{(?<names>[^}]*)\}/u
const WIDE_PAIR_WIDTH = 4
const CUT_LIMIT = 4

describe("displayWidth without the Bun global", () => {
  test("agrees with Bun.stringWidth on the labels the panes draw", () => {
    for (const sample of SAMPLES) {
      expect({ sample, width: displayWidth(sample) }).toEqual({
        sample,
        width: Bun.stringWidth(sample),
      })
    }
  })

  test("loads and measures in a context that has no Bun", async () => {
    const source = await Bun.file(new URL("../src/displayWidth.ts", import.meta.url)).text()
    const code = new Bun.Transpiler({ loader: "ts" })
      .transformSync(source)
      .replace(EXPORT_LIST, "return {$<names>}")
    // A fresh context holds the language built-ins only, as the Claude Code mod's runtime does.
    const library = runInNewContext(`(function () {${code}})()`)
    expect(runInNewContext("typeof Bun")).toBe("undefined")
    expect(library.displayWidth("漢字")).toBe(WIDE_PAIR_WIDTH)
    expect(library.truncateLabel("abcdef", CUT_LIMIT)).toBe("abc…")
    expect(truncateLabel("abcdef", CUT_LIMIT)).toBe("abc…")
  })
})
