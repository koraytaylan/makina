import { expect, test } from "bun:test"
import { parseRoleStreamLine } from "../src/claude/roleStream.ts"
import { wireLine } from "./fixtures/claudeStubRecords.ts"

test("an API failure record is classified as an errored assistant message, not a model reply", () => {
  const parsed = parseRoleStreamLine(
    wireLine({
      type: "assistant",
      isApiErrorMessage: true,
      error: "model_not_found",
      apiErrorStatus: 404,
      message: {
        id: "msg_err",
        model: "<synthetic>",
        stopReason: "stop_sequence",
        content: [{ type: "text", text: "There's an issue with the selected model." }],
      },
    }),
  )
  expect(parsed).toMatchObject({
    kind: "event",
    event: { kind: "assistant", messageId: "msg_err", error: "model_not_found" },
  })
})

test("an API failure record without a named error still counts as an error", () => {
  const parsed = parseRoleStreamLine(
    wireLine({
      type: "assistant",
      isApiErrorMessage: true,
      message: { id: "msg_unnamed", model: "<synthetic>", stopReason: null, content: [] },
    }),
  )
  expect(parsed).toMatchObject({ kind: "event", event: { error: "api error" } })
})
