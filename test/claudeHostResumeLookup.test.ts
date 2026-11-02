import { expect, test } from "bun:test"
import { readAutoResumeMarker, UNLOAD_REASON, writeAutoResumeMarker } from "../src/backgroundRun.ts"
import { loadCheckpoint, saveCheckpoint } from "../src/checkpoint.ts"
import { startClaudeServer } from "../src/claude/lifecycle.ts"
import { interruptedCause } from "../src/factoryContext.ts"
import { engineConfig, serveUntilAborted, WAIT_LABEL } from "./claudeLifecycleFixtures.ts"
import { locatingRecordingHost } from "./claudeLocatingHost.ts"
import { framedInput, SESSION_ID } from "./claudeMcpHarness.ts"
import {
  eventQueue,
  fakeRoles,
  LABEL,
  POLL,
  savedRun,
  supervisorOver,
} from "./claudeRoleLifecycleFixtures.ts"
import { scratchDirectories } from "./execution.ts"
import { pollUntil, within } from "./timing.ts"

const scratch = scratchDirectories("claude-host-resume-lookup-")

test("a saved run whose invoking session lookup fails for another reason keeps its session and its marker", async () => {
  const root = await scratch()
  const slug = "0001-lookup-failure"
  const savedSession = "ses_lookup_fails_once"
  await savedRun(root, slug, "stopped", savedSession)
  const saved = await within(loadCheckpoint(root, slug), LABEL)
  if (saved === undefined) {
    throw new Error("the saved run was not written")
  }
  await saveCheckpoint(root, { ...saved, stopReason: interruptedCause(UNLOAD_REASON) })
  await writeAutoResumeMarker(root, slug, { at: Date.now(), attempts: 0, reason: UNLOAD_REASON })
  const calls: string[] = []
  const lifecycle = await within(
    startClaudeServer(engineConfig(root, SESSION_ID), eventQueue([]), {
      createHost: locatingRecordingHost(calls, savedSession, root, 1),
      serve: serveUntilAborted(),
      roles: supervisorOver(fakeRoles().create),
    }),
    WAIT_LABEL,
  )
  const controller = new AbortController()
  const running = lifecycle.run(framedInput([]), () => undefined, controller.signal)
  // The failed lookup is a refusal that keeps the marker, with one reload attempt spent.
  const kept = await pollUntil(() => readAutoResumeMarker(root, slug)?.attempts === 1, POLL)
  controller.abort()
  await within(running, LABEL)
  expect(kept).toBe(true)
  // No report reached the live session: a prompt would record its name.
  expect(calls).not.toContain("prompt")
  expect((await loadCheckpoint(root, slug))?.invokingSessionID).toBe(savedSession)
})
