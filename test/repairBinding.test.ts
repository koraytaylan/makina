import { expect, test } from "bun:test"
import { repairStartNotice } from "../src/repairBinding.ts"

test("the start notice names the Code Mode repair feedback tool, and the direct host is refused rather than given a tool it lacks", () => {
  expect(() => repairStartNotice("direct")).toThrow(
    "refused: this host has no repair feedback channel, so a repair is started from its own command here",
  )
  expect(repairStartNotice("code-mode")).toContain("then call makina_repair_feedback exactly once.")
})
