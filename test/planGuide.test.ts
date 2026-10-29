import { expect, test } from "bun:test"
import { planGuide } from "../src/planGuide.ts"

test("the plan guide names verify and validate_plan as the calling host names them", () => {
  const direct = planGuide("direct")
  expect(direct).toContain("request configured lightweight checks through verify,")
  expect(direct).toContain("Validate drafts with validate_plan and resolve every issue")
  expect(direct).not.toContain("makina_verify")
  const codeMode = planGuide("code-mode")
  expect(codeMode).toContain("request configured lightweight checks through tools.makina.verify,")
  expect(codeMode).toContain(
    "Validate drafts with tools.makina.validate_plan and resolve every issue",
  )
})
