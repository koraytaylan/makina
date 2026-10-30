import { expect, test } from "bun:test"
import { realpath } from "node:fs/promises"
import { createRoleProcessFactory } from "../src/claude/roleProcess.ts"
import { PID_RECORD_FILE } from "../src/claude/roleProcessRegistry.ts"
import { ROLE_PERMISSION_MODE, TERMINATE_GRACE_MS } from "../src/claude/roleSession.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { signalProcessGroup } from "../src/runShell.ts"
import { SESSION_ID } from "./claudeRoleHarness.ts"
import { NO_SIGNAL, treeSnapshot } from "./claudeRoleProcessHarness.ts"
import { scratchDirectories } from "./execution.ts"
import { stubFlags, stubSpec, writeClaudeLauncher } from "./fixtures/claudeStub.ts"
import { STUB_INITIALIZE } from "./fixtures/claudeStubNames.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("claude-role-process-start-")
/** Bound for a start refused after its kill failed: the terminate grace plus room for the refusal. */
const START_REFUSAL_WAIT_MS = 15_000
/** The initialize refusal the stub reports when it names another permission mode. */
const INITIALIZE_REFUSAL_REASON = `role initialize reports permission mode default, not ${ROLE_PERMISSION_MODE}`

test(
  "a failed start whose kill cannot be delivered is refused after the terminate grace, not left waiting on its exit",
  async () => {
    const root = await realpath(await scratch())
    const executable = await writeClaudeLauncher(root)
    const spec = stubSpec(root, SESSION_ID, {
      env: { [STUB_INITIALIZE]: '{"current_permission_mode":"default"}' },
    })
    const groups: number[] = []
    // The SIGKILL that fails the start is refused, so the launched group keeps running; every other signal is real.
    const role = createRoleProcessFactory(
      () => stubFlags(),
      (groupPid, signal) => {
        groups.push(groupPid)
        if (signal === "SIGKILL") {
          return "EPERM: injected"
        }
        return signalProcessGroup(groupPid, signal)
      },
    )(executable)
    try {
      const message = await within(
        role.start(spec, NO_SIGNAL).then(
          () => "started",
          (error: unknown) => errorMessage(error),
        ),
        "refused start",
        START_REFUSAL_WAIT_MS,
      )
      expect(message).toBe(
        `refused: role ${SESSION_ID} did not exit within ${TERMINATE_GRACE_MS} ms after its start failed: ${INITIALIZE_REFUSAL_REASON}`,
      )
      expect(groups).toHaveLength(1)
      // The launched process is still alive, so its pid record must stay for a later reap.
      expect(await treeSnapshot(spec.stateDir)).toContain(PID_RECORD_FILE)
    } finally {
      for (const pid of groups) {
        signalProcessGroup(pid, "SIGKILL")
      }
    }
  },
  START_REFUSAL_WAIT_MS,
)
