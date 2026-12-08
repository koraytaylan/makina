/**
 * `/makina-watch` on the second host: the mod runs it through the core's own command, so its three
 * forms and its refusals answer as on OpenCode, and an argument it does not take is refused first.
 */
import { afterEach, expect, test } from "bun:test"
import { WATCH_COMMAND_TEXT } from "@makina/core/commandText.ts"
import type { DirectWorkflows } from "@makina/core/directWorkflows.ts"
import { watchIsLive } from "@makina/core/modeControl.ts"
import { startMakina } from "@makina/core/plugin.ts"
import type { MakinaToolResult } from "@makina/core/pluginContract.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { commandUsage } from "../src/commandCatalog.ts"
import { runHostCommand } from "../src/commands.ts"
import { bindDirectWorkflows } from "../src/directBinding.ts"
import { createClaudeHost } from "../src/host.ts"
import { repository } from "./claudeBridgeHarness.ts"
import { engineConfig } from "./claudeLifecycleFixtures.ts"

const scratch = scratchDirectories("claude-watch-command-")
const SESSION = "ses_watch"
const WATCH = WATCH_COMMAND_TEXT.name
/** Polls a stopped watch is given to end: its control looks for the stop every half second. */
const STOP_POLLS = { attempts: 300, intervalMs: 10 }

let unbind: (() => void) | undefined
afterEach(() => {
  unbind?.()
  unbind = undefined
})

/** Binds direct workflows whose watch answers `result`; returns the watch requests they saw. */
function bindWatch(result: MakinaToolResult): unknown[] {
  const requests: unknown[] = []
  const unused = () => Promise.reject(new Error("not expected"))
  const direct: DirectWorkflows = {
    requestRestatement: unused,
    startRestatedPlanning: unused,
    startImplementation: unused,
    startAutoImplementation: unused,
    startItemImplementation: () => Promise.resolve(undefined),
    startRepair: unused,
    watch: (request) => {
      requests.push(request)
      return Promise.resolve(result)
    },
    planningStatus: () => undefined,
  }
  unbind = bindDirectWorkflows(direct)
  return requests
}

test("each form reaches the core's watch with the main session, its checkout and its argument", async () => {
  const root = await repository(scratch)
  const requests = bindWatch({ content: "Makina watch started." })
  const run = (args: string) =>
    runHostCommand({ projectDir: root, sessionId: SESSION }, WATCH, args)
  expect(await run("")).toEqual({ ok: true, text: "Makina watch started." })
  expect(await run(" stop ")).toEqual({ ok: true, text: "Makina watch started." })
  expect(await run("STATUS")).toEqual({ ok: true, text: "Makina watch started." })
  expect(requests).toEqual([
    { sessionId: SESSION, root, argument: "" },
    { sessionId: SESSION, root, argument: " stop " },
    { sessionId: SESSION, root, argument: "STATUS" },
  ])
})

test("an argument the command does not take, or no session id, is refused before the core is asked", async () => {
  const root = await repository(scratch)
  const requests = bindWatch({ content: "unexpected" })
  expect(await runHostCommand({ projectDir: root, sessionId: SESSION }, WATCH, "now")).toEqual({
    ok: false,
    reason: "invalid-arguments",
    message: `Usage: ${commandUsage(WATCH)}`,
  })
  expect(await runHostCommand({ projectDir: root }, WATCH, "")).toEqual({
    ok: false,
    reason: "command-failed",
    message: `/${WATCH} needs the main chat's session id, which Claude Code did not report; nothing was started`,
  })
  expect(requests).toEqual([])
})

test("a refused watch is the command's refusal, with the core's own text", async () => {
  const root = await repository(scratch)
  const refusal = "Makina watch refused: a watch is already running for this repository"
  bindWatch({ content: refusal, failed: true })
  expect(await runHostCommand({ projectDir: root, sessionId: SESSION }, WATCH, "")).toEqual({
    ok: false,
    reason: "command-failed",
    message: refusal,
  })
})

test("through the real core, the watch starts, refuses a second start, describes itself and stops", async () => {
  const root = await repository(scratch)
  const parts = createClaudeHost(engineConfig(root, SESSION))
  await withStateHome("claude-watch-state-", async () => {
    const unload = await startMakina(parts.host, { log: () => undefined })
    const run = (args: string) =>
      runHostCommand({ projectDir: root, sessionId: SESSION }, WATCH, args)
    try {
      expect(await run("")).toEqual({
        ok: true,
        text: `Makina watch started: it implements the approved plans, lands each finished plan on develop, and looks for work every 60 s until /${WATCH} stop or /makina-stop ends it.`,
      })
      expect(await watchIsLive(root)).toBe(true)
      expect(await run("")).toEqual({
        ok: false,
        reason: "command-failed",
        message: `Makina watch refused: a watch is already running for this repository in this conversation; /${WATCH} status shows what it is doing and /${WATCH} stop ends it`,
      })
      const status = await run("status")
      expect(status).toEqual({ ok: true, text: expect.stringContaining("Makina watch: on since") })
      expect(await run("stop")).toEqual({
        ok: true,
        text: "Stop requested for the watch: it ends at once and stops the run it started; landed work is preserved.",
      })
      expect(await pollUntil(async () => !(await watchIsLive(root)), STOP_POLLS)).toBe(true)
      expect(await run("stop")).toEqual({
        ok: true,
        text: "No watch is running for this repository.",
      })
    } finally {
      await unload()
    }
  })
})
