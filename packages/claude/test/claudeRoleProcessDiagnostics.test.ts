import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { createRoleProcessFactory } from "../src/roleProcess.ts"
import {
  CLOSE_GRACE_MS,
  closeStartedRoles,
  NO_SIGNAL,
  runTurn,
  startRole,
  startStub,
} from "./claudeRoleProcessHarness.ts"
import { persistTranscript, stubFlags, writeClaudeLauncher } from "./fixtures/claudeStub.ts"
import { STUB_MODE } from "./fixtures/claudeStubNames.ts"

const scratch = scratchDirectories("claude-role-diagnostics-")
afterEach(closeStartedRoles)

test("a restart that exits before answering its initialize reports the process's stderr, decoded whole", async () => {
  const { spec, role, root } = await startStub(scratch)
  await runTurn(role, "admission-1", "remember")
  await within(role.close(CLOSE_GRACE_MS), "close")
  await persistTranscript(join(root, "home"), spec.sessionId)
  const executable = await writeClaudeLauncher(root)
  const again = createRoleProcessFactory(() => stubFlags())(executable)
  const failure = await within(
    startRole(
      again,
      { ...spec, env: { ...spec.env, [STUB_MODE]: "exit-on-resume" } },
      NO_SIGNAL,
    ).then(
      () => undefined,
      (error: unknown) => error,
    ),
    "restart",
  )
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toContain(
    "exited with code 1 before answering a control request",
  )
  expect((failure as Error).message).toContain("resume failed: é")
  expect((failure as Error).message).not.toContain("�")
})
