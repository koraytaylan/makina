import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { IMPLEMENT_COMMAND_NAME } from "../src/commandText.ts"
import type { SessionApi } from "../src/sessions.ts"
import { danglingReviewWorktrees, largeIntegrationHarness } from "./factoryE2eBoundedReview.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  registerFactoryE2eHooks,
  SIBLING_ABORT_DEADLINE_MS,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { injectPermanentFailure, siblingBatchScript } from "./factoryE2eProtectedHelpers.ts"
import { ACCEPT, checkoutOf, DEVELOP, verdictReply } from "./factoryE2eScripts.ts"
import { neutralView } from "./neutralSession.ts"

registerFactoryE2eHooks()

test(
  "a failed batch interrupts its in-flight sibling review session through the host",
  async () => {
    const script = siblingBatchScript()
    const h = await largeIntegrationHarness("bounded-sibling-abort", script.handler)
    h.config.concurrency = 2
    // Without cancellation the sibling would wait forever; release it late so the test fails instead.
    const fallback = setTimeout(script.release, SIBLING_ABORT_DEADLINE_MS)
    const promptedWith = (sessionId: string, prompt: string | undefined) =>
      prompt !== undefined && h.api.promptsOf(sessionId).includes(prompt)
    const contextStub = injectPermanentFailure(h.api, (sessionId) =>
      promptedWith(sessionId, script.state.failing),
    )
    const interrupt = h.api.interrupt.bind(h.api)
    const interruptStub = spyOn(h.api, "interrupt").mockImplementation((input) => {
      if (promptedWith(input.sessionID, script.state.sibling)) {
        script.interrupted()
      }
      return interrupt(input)
    })
    try {
      await expect(h.run()).rejects.toThrow("provider.invalid-request (HTTP 413)")
      expect(script.state.sibling).toBeDefined()
      expect(script.state.interruptedWhileRunning).toBe(true)
      expect(
        h.api.created.some((entry) => String(entry.title).includes("final cross-cutting")),
      ).toBe(false)
      expect(await danglingReviewWorktrees(h.root)).toEqual([])
    } finally {
      clearTimeout(fallback)
      script.release()
      contextStub.mockRestore()
      interruptStub.mockRestore()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "compacted integration fixes are host-committed and independently reviewed before landing",
  async () => {
    const h = await harness("compacted-integration", "bun run checks/verify-mathmod.ts", {
      develop: DEVELOP,
      review: ACCEPT,
      integration: ({ ordinal }) => {
        if (ordinal === 1) {
          return verdictReply("REJECT", [
            { title: "missing integration note", severity: "major", file: "README.md" },
          ])
        }
        return verdictReply("ACCEPT")
      },
      integrationFix: async ({ prompt }) => {
        await writeFile(
          join(checkoutOf(prompt), "docs", "compacted-note.md"),
          "Host must verify and review this repair.\n",
        )
        return "Fixed; host commits and verifies."
      },
    })
    const originalPrompt = h.api.prompt.bind(h.api)
    const originalContext = h.api.context.bind(h.api)
    const repairSessions = new Set<string>()
    const promptStub = spyOn(h.api, "prompt").mockImplementation(async (input) => {
      const result = await originalPrompt(input)
      if (!String(input.text).startsWith("Integration review round")) {
        return result
      }
      repairSessions.add(String(input.sessionID))
      return { id: "msg-0" }
    })
    const context = spyOn(h.api, "context").mockImplementation(async (input) => {
      const messages = await originalContext(input)
      if (repairSessions.has(input.sessionID)) {
        return [{ type: "compaction", id: "compacted", status: "completed" }, ...messages.slice(1)]
      }
      return messages
    })
    const api: SessionApi = neutralView(h.api)
    api.ownsCompactedTurn = (input) =>
      repairSessions.has(input.sessionID) && input.promptID === "msg-0"
    try {
      expect(await h.run()).toStartWith("completed:")
      expect(repairSessions.size).toBe(1)
      expect(await Bun.file(join(h.root, "docs", "compacted-note.md")).text()).toContain(
        "verify and review",
      )
      expect(
        h.api.prompts.filter((text) => text.startsWith("Integration review round")),
      ).toHaveLength(1)
    } finally {
      promptStub.mockRestore()
      context.mockRestore()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a protected review finding the amendment architect declines blocks for authorized repair instead of looping", async () => {
  let fixes = 0
  const h = await harness("protected-review-finding", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () =>
      verdictReply("REJECT", [
        {
          title: "frozen policy conflicts with the implementation",
          severity: "major",
          file: "docs/plans/0001-add-math-module/ARCHITECTURE.md",
        },
      ]),
    integrationFix: () => {
      fixes += 1
      return "Cannot change the protected plan record."
    },
    amendment: () => "The frozen policy is correct; the implementation must change instead.",
  })
  const report = await h.run()
  expect(report).toStartWith("failed: integration review did not close")
  expect(report).toContain("protected plan-record change")
  expect(report).toContain(
    `rerunning /${IMPLEMENT_COMMAND_NAME} 0001-add-math-module to retry only this stage`,
  )
  expect(report).toContain(
    "the architect made no authorized plan-record change: The frozen policy is correct",
  )
  expect(fixes).toBe(0)
  expect(
    h.api.created.some((entry) => String(entry.title).startsWith("Architect: integration fixes")),
  ).toBe(false)
  // The one escalation is spent; the declined amendment leaves the approved revision in place.
  expect(
    h.api.created.filter((entry) => String(entry.title).startsWith("Architect: plan amendment")),
  ).toHaveLength(1)
  expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.planApproved).toBeUndefined()
})
