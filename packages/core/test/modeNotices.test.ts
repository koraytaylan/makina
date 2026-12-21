import { expect, test } from "bun:test"
import {
  LeftPlanNotices,
  MAX_LEFT_PLAN_NOTICES,
  MAX_LEFT_PLAN_REASON_CHARACTERS,
} from "../src/modeNotices.ts"
import { noop } from "../src/noop.ts"
import { notifier } from "../src/sessionActivity.ts"
import { pollUntil, within } from "./timing.ts"

const POLLS = { attempts: 100, intervalMs: 1 }

test("one notice caps the reasons and names the remaining plans on a later pass", async () => {
  const left = Array.from({ length: MAX_LEFT_PLAN_NOTICES + 1 }, (_, index) => ({
    slug: `plan-${index}`,
    reason: "cause ".repeat(MAX_LEFT_PLAN_REASON_CHARACTERS),
  }))
  const noticeTexts: string[] = []
  const notify = notifier(
    {
      prompt: () => Promise.reject(new Error("unexpected prompt")),
      synthetic: (input) => {
        noticeTexts.push(String(input.description))
        return Promise.resolve()
      },
    },
    "main",
  )
  const notices = new LeftPlanNotices(
    { name: "Watch", log: noop, notify },
    new AbortController().signal,
    true,
  )
  try {
    notices.offer(left)
    expect(noticeTexts).toHaveLength(1)
    const [first] = noticeTexts
    expect(first).toContain("1 more plan left for you; see the dashboard")
    for (const { slug } of left.slice(0, MAX_LEFT_PLAN_NOTICES)) {
      expect(first).toContain(slug)
    }
    expect(first).not.toContain(left[MAX_LEFT_PLAN_NOTICES].slug)
    expect(first.length).toBeLessThan(MAX_LEFT_PLAN_REASON_CHARACTERS * (MAX_LEFT_PLAN_NOTICES + 1))
    expect(
      await pollUntil(() => {
        notices.offer(left)
        return noticeTexts.length === 2
      }, POLLS),
    ).toBe(true)
    expect(noticeTexts[1]).toContain(left[MAX_LEFT_PLAN_NOTICES].slug)
    expect(noticeTexts[1]).not.toContain(left[0].slug)
  } finally {
    await notices.close()
  }
})

test("the mode cancels its pending batch before the final outcome", async () => {
  const pending = Promise.withResolvers<unknown>()
  const started = Promise.withResolvers<AbortSignal | undefined>()
  const text: string[] = []
  const notify = notifier(
    {
      prompt: () => Promise.reject(new Error("unexpected prompt")),
      synthetic: (input, options) => {
        const description = String(input.description)
        if (description.includes("left")) {
          started.resolve(options?.signal)
          return pending.promise
        }
        text.push(description)
        return Promise.resolve()
      },
    },
    "main",
  )
  const notices = new LeftPlanNotices(
    { name: "Watch", log: noop, notify },
    new AbortController().signal,
    true,
  )
  try {
    notices.offer([{ slug: "plan-a", reason: "left for you" }])
    const signal = await within(started.promise, "left-plan notice")
    await within(notices.close(), "pending notice cancellation")
    expect(signal?.aborted).toBe(true)
    await notify.outcome("watch finished")
    expect(text).toEqual(["watch finished"])
  } finally {
    pending.resolve({})
    await notices.close()
  }
})
