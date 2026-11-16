import { expect, test } from "bun:test"
import type { HostRequestPayload } from "../src/claude/bridgeRequests.ts"
import { deliverNotice, type PublishToMod } from "../src/claude/mainSessionDelivery.ts"
import { NOTICE_FRAME, PROGRESS_METADATA_KEY } from "../src/sessionActivity.ts"

function recorder(): {
  published: { payload: HostRequestPayload; label: string }[]
  publish: PublishToMod
} {
  const published: { payload: HostRequestPayload; label: string }[] = []
  return {
    published,
    publish: (payload, label) => {
      published.push({ payload, label })
    },
  }
}

test("a progress notice is written on the transcript as a summary, not only shown as a toast", () => {
  const { published, publish } = recorder()
  deliverNotice(
    {
      text: `${NOTICE_FRAME}\nProving plan 1 of 2: alpha`,
      description: "Proving plan 1 of 2: alpha",
      metadata: { [PROGRESS_METADATA_KEY]: true },
    },
    publish,
  )
  expect(published).toHaveLength(1)
  expect(published[0]?.payload).toEqual({
    kind: "summary",
    text: "Proving plan 1 of 2: alpha",
  })
})

test("a plain notice stays a toast-level notice", () => {
  const { published, publish } = recorder()
  deliverNotice({ text: `${NOTICE_FRAME}\nsomething`, description: "something" }, publish)
  expect(published).toHaveLength(1)
  expect(published[0]?.payload.kind).toBe("notice")
})
