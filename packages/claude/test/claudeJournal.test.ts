/** What the engine journals of its own: a role process's stream, and a fault nothing caught. */
import { afterEach, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { withJournal } from "@makina/core/journal.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { journalEntries, journalOfType, testJournal } from "@makina/core/test/journalFixture.ts"
import { type FaultingProcess, recordFaults } from "../src/serverFaults.ts"
import { closeStartedRoles, runTurn, startStub } from "./claudeRoleProcessHarness.ts"
import { STUB_TEXT } from "./fixtures/claudeStubNames.ts"

const scratch = scratchDirectories("claude-journal-")
afterEach(closeStartedRoles)

test("a role process's stream is journaled in both directions", async () => {
  const journal = await testJournal()
  const spec = await withJournal(journal, async () => {
    const started = await startStub(scratch, { [STUB_TEXT]: "ALPHA-7" })
    await runTurn(started.role, "admission-1", "say the token")
    return started.spec
  })
  const lines = await journalEntries(journal.directory, `sessions/${spec.sessionId}`)
  const text = (direction: string) =>
    JSON.stringify(lines.filter((line) => line.direction === direction))
  expect(text("sent")).toContain("say the token")
  expect(text("received")).toContain("ALPHA-7")
})

test("a fault nothing caught is journaled, and an unhandled rejection still fails the exit status", async () => {
  const journal = await testJournal()
  const server = Object.assign(new EventEmitter(), { pid: 1 }) as EventEmitter & FaultingProcess
  withJournal(journal, () => {
    recordFaults(server)
    server.emit("uncaughtExceptionMonitor", new Error("thrown"))
    expect(server.exitCode).toBeUndefined()
    server.emit("unhandledRejection", new Error("rejected"))
  })
  expect(server.exitCode).toBe(1)
  expect(await journalOfType(journal.directory, "failure")).toMatchObject([
    { where: "engine server uncaught exception", error: { message: "thrown" } },
    { where: "engine server unhandled rejection", error: { message: "rejected" } },
  ])
})
