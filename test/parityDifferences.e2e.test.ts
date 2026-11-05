/**
 * Phase 6 parity suite, documented differences: behavior the two hosts intentionally do not share.
 * Each difference is asserted on both sides, so a change to either host fails here rather than
 * silently drifting. Shared outcomes live in `test/parity.e2e.test.ts`.
 */
import { describe, expect, test } from "bun:test"
import { startPlanAuthor } from "../src/author.ts"
import { runHostCommand } from "../src/claude/commands.ts"
import { noop } from "../src/noop.ts"
import { startMakina } from "../src/plugin.ts"
import { notifier, REPORT_FRAME } from "../src/sessionActivity.ts"
import { withStateHome } from "./env.ts"
import {
  CORE_COMMAND_NAMES,
  DIRECT_COMMAND_NAMES,
  MAIN_CHAT,
  OPENCODE,
  PARITY_TEST_TIMEOUT_MS,
  PLANNING_INVOCATION,
  refusalOf,
  SECOND_HOST,
} from "./parityFixtures.ts"
import { parityLifecycle } from "./parityHosts.ts"
import { makinaHost } from "./pluginHooks.ts"

const { hostFor } = parityLifecycle()

/** Main-chat delivery: OpenCode carries the steer mode; the second host publishes a report with none. */
function deliveryDifference(): void {
  test(
    "main-chat delivery: OpenCode carries steer delivery; the second host publishes a report with none",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      await startPlanAuthor({ api: opencode.api, root: opencode.root, ...PLANNING_INVOCATION })
      expect(opencode.mainChat()[0]?.delivery).toBe("steer")

      const second = await hostFor(SECOND_HOST, true)
      await startPlanAuthor({ api: second.api, root: second.root, ...PLANNING_INVOCATION })
      const [record] = second.mainChat()
      expect(record?.kind).toBe("report")
      expect(record && "delivery" in record).toBe(false)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Final reports: OpenCode relays the framed report through the model; the second host shows its body as a summary. */
function finalReportDifference(): void {
  test(
    "a final report: OpenCode prompts the framed report; the second host publishes its body as a summary, with no prompt",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      await notifier(opencode.api, MAIN_CHAT).report("Run landed.")
      expect(opencode.mainChat().map((record) => record.text)).toEqual([
        `${REPORT_FRAME}\n\nRun landed.`,
      ])

      const second = await hostFor(SECOND_HOST, true)
      await notifier(second.api, MAIN_CHAT).report("Run landed.")
      expect(second.mainChat()).toEqual([{ text: "Run landed.", kind: "summary" }])
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Transcript and attachments: each host's own main-session read and prompt surface. */
function surfaceDifferences(): void {
  test(
    "the main session transcript: OpenCode reads it; the second host refuses because Claude Code does not expose it",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      expect(await opencode.readMainTranscript()).toHaveLength(1)

      const second = await hostFor(SECOND_HOST, true)
      expect(await refusalOf(second.readMainTranscript())).toContain(
        "the main session's transcript is not readable by Claude Code",
      )
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "prompt attachments: OpenCode forwards them; the second host refuses them",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      expect(await opencode.attachmentOutcome()).toBe("accepted")

      const second = await hostFor(SECOND_HOST, true)
      expect(await second.attachmentOutcome()).toContain(
        "Claude Code does not forward prompt attachments",
      )
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Commands: OpenCode registers the core commands; the second host runs plan, implement and repair itself. */
function commandDifferences(): void {
  test(
    "the core commands: OpenCode registers plan, approve, implement and repair",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      const { host, commands } = makinaHost(opencode.api, opencode.root)
      const unload = await withStateHome("parity-commands-", () => startMakina(host, { log: noop }))
      try {
        expect(CORE_COMMAND_NAMES.filter((name) => commands.has(name))).toEqual(CORE_COMMAND_NAMES)
      } finally {
        await unload()
      }
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "plan, implement and repair: the second host runs each itself, and without the main chat's session id refuses it",
    async () => {
      const second = await hostFor(SECOND_HOST, true)
      const results = await Promise.all(
        DIRECT_COMMAND_NAMES.map((name) => runHostCommand({ projectDir: second.root }, name, "1")),
      )
      for (const [index, result] of results.entries()) {
        expect(result).toEqual({
          ok: false,
          reason: "command-failed",
          message: `/${DIRECT_COMMAND_NAMES[index]} needs the main chat's session id, which Claude Code did not report; nothing was started`,
        })
      }
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

describe("documented differences between the two hosts", () => {
  deliveryDifference()
  finalReportDifference()
  surfaceDifferences()
  commandDifferences()
})
