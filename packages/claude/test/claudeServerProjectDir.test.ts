import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { killServers, SERVER_BOUND_MS, startEngineServer } from "./claudeEngineServerHarness.ts"

const scratch = scratchDirectories("es-")

afterEach(killServers)

test("the server refuses to start without CLAUDE_PROJECT_DIR, before it makes a directory or writes a credential", async () => {
  const server = await startEngineServer({ stateHome: await scratch() })
  expect(server.report).toBe(
    "the makina engine server could not start: CLAUDE_PROJECT_DIR is not set",
  )
  expect(await within(server.exited, "server exit", SERVER_BOUND_MS)).toBe(1)
  expect(existsSync(server.root)).toBe(false)
})

test("the server refuses to start without the Claude Code process it serves, says why in the diagnostics log, and makes no directory", async () => {
  const stateHome = await scratch()
  const server = await startEngineServer({ stateHome, project: await scratch(), argv: [] })
  expect(await within(server.exited, "server exit", SERVER_BOUND_MS)).toBe(1)
  expect(server.report).toBe("")
  expect(existsSync(server.root)).toBe(false)
  expect(await readFile(join(stateHome, "makina", "diagnostics.log"), "utf8")).toContain(
    "the makina engine server could not start: the Claude Code process id is missing from the arguments",
  )
})
