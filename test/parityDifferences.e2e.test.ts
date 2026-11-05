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
import { withStateHome } from "./env.ts"
import {
  CORE_COMMAND_NAMES,
  OPENCODE,
  PARITY_TEST_TIMEOUT_MS,
  PLANNING_INVOCATION,
  refusalOf,
  SECOND_HOST,
  TOOL_ONLY_COMMAND_NAMES,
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

/** Commands: OpenCode registers the core commands; the second host lists them but refuses to run them. */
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
    "the tool-only core commands: the second host lists them but its host_command refuses each as unknown-command",
    async () => {
      const second = await hostFor(SECOND_HOST, true)
      const results = await Promise.all(
        TOOL_ONLY_COMMAND_NAMES.map((name) =>
          runHostCommand({ projectDir: second.root }, name, ""),
        ),
      )
      for (const result of results) {
        expect(result).toMatchObject({ ok: false, reason: "unknown-command" })
      }
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

describe("documented differences between the two hosts", () => {
  deliveryDifference()
  surfaceDifferences()
  commandDifferences()
})
