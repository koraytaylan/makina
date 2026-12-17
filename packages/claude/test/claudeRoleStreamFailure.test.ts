import { expect, test } from "bun:test"
import { PROVIDER_TRANSPORT_ERROR_TYPE } from "@makina/core/sessionFailure.ts"
import { parseRoleStreamLine } from "../src/roleStream.ts"
import { apiFailureLine, wireLine } from "./fixtures/claudeStubRecords.ts"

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
    event: {
      kind: "assistant",
      messageId: "msg_err",
      error: { status: 404, message: "model_not_found" },
    },
  })
})

test("an API failure record without a named error keeps its HTTP status", () => {
  const parsed = parseRoleStreamLine(
    wireLine({
      type: "assistant",
      isApiErrorMessage: true,
      apiErrorStatus: 402,
      message: { id: "msg_unnamed", model: "<synthetic>", stopReason: null, content: [] },
    }),
  )
  expect(parsed).toMatchObject({
    kind: "event",
    event: { error: { status: 402, message: "api error" } },
  })
})

test.each([
  ["a refused connection", {}],
  ["a connection that stalled", { apiError: "stream_idle_timeout" }],
  ["a lost connection with no cause named", { apiError: undefined }],
  ["a status reported as null", { apiErrorStatus: null }],
])("%s is a lost provider connection", (_label, fields) => {
  expect(parseRoleStreamLine(apiFailureLine(fields))).toMatchObject({
    kind: "event",
    event: {
      kind: "assistant",
      error: { type: PROVIDER_TRANSPORT_ERROR_TYPE, message: "server_error" },
    },
  })
})

test.each([
  ["a fractional status", { apiErrorStatus: 402.5 }],
  ["a status outside the HTTP range", { apiErrorStatus: 600 }],
  ["a certificate the host does not trust", { apiError: "tls_untrusted_ca" }],
  ["a gateway that rewrote the reply", { apiError: "gateway_content_type" }],
  ["a failed login with no status", { apiError: undefined, error: "authentication_failed" }],
])("%s stays an ordinary failed turn", (_label, fields) => {
  const parsed = parseRoleStreamLine(apiFailureLine(fields))
  expect(parsed).toMatchObject({
    kind: "event",
    event: { kind: "assistant", error: expect.any(String) },
  })
})

test("the result of a failed request fails its turn with its diagnostic, whatever its success subtype says", () => {
  const parsed = parseRoleStreamLine(
    wireLine({
      type: "result",
      subtype: "success",
      isError: true,
      result: "API Error: Connection refused",
      sessionId: "s",
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    }),
  )
  expect(parsed).toMatchObject({
    kind: "result",
    outcome: "failed",
    error: "API Error: Connection refused",
  })
})
