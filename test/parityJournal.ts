/** The parity suite's journal drives: what both hosts journal alike, and what each keeps of a role session. */
import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { API_FAILURE_TEXT } from "@makina/claude/test/fixtures/claudeStubRecords.ts"
import { PARITY_TEST_TIMEOUT_MS, SECOND_HOST } from "@makina/claude/test/parityFixtures.ts"
import { withJournal } from "@makina/core/journal.ts"
import { PROVIDER_TRANSPORT_ERROR_TYPE } from "@makina/core/sessionFailure.ts"
import { journalEntries, journalOfType, testJournal } from "@makina/core/test/journalFixture.ts"
import { journalNativeRows } from "@makina/opencode/pluginSessionTranscript.ts"
import type { parityLifecycle } from "./parityHosts.ts"

type HostFor = ReturnType<typeof parityLifecycle>["hostFor"]

/** A role's turn is journaled alike: what it was asked, and how it failed. */
function journalScenarios(hostName: string, hostFor: HostFor): void {
  test(
    "a role turn is journaled: its prompt, and the failure that ended it",
    async () => {
      const host = await hostFor(hostName, false)
      const journal = await testJournal()
      await withJournal(journal, () => host.lostConnectionFailure())
      expect(await journalOfType(journal.directory, "prompt")).toMatchObject([
        { text: "do the task" },
      ])
      expect(await journalOfType(journal.directory, "failure")).toMatchObject([
        {
          where: "role turn",
          error: { message: `${PROVIDER_TRANSPORT_ERROR_TYPE}: ${API_FAILURE_TEXT}` },
        },
      ])
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/**
 * What a journal holds of a role session: OpenCode's own rows, tool calls among them; of the second host's agent, the
 * copy of the transcript that host keeps.
 */
function journaledSessionDifference(hostFor: HostFor): void {
  test(
    "a role session in the journal: OpenCode's own rows; the second host's copy of its agent's transcript",
    async () => {
      const journal = await testJournal()
      const row = { id: "m1", type: "assistant", content: [{ type: "tool", name: "read" }] }
      withJournal(journal, () => journalNativeRows("child-role", [row]))
      expect(await journalEntries(journal.directory, "sessions/child-role")).toMatchObject([
        { record: row },
      ])
      const second = await hostFor(SECOND_HOST, false)
      await withJournal(journal, () => second.lostConnectionFailure())
      const [copy] = await journalOfType(journal.directory, "transcript")
      const copied = join(
        journal.directory,
        "sessions",
        `${String(copy?.sessionId)}.transcript.jsonl`,
      )
      expect(await readFile(copied, "utf8")).toContain("server_error")
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

export { journaledSessionDifference, journalScenarios }
