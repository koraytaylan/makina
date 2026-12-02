import { afterEach, expect, test } from "bun:test"
import { chmod, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { ROLE_EXECUTABLE } from "@makina/core/roleHomeTrees.ts"
import { REPEAT, repeatSequentially } from "@makina/core/sequential.ts"
import { EXECUTABLE_MODE, scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { createRoleProcessFactory } from "../src/roleProcess.ts"
import { assertRoleNotLive, PID_RECORD_FILE } from "../src/roleProcessRegistry.ts"
import { SESSION_ID } from "./claudeRoleHarness.ts"
import {
  closeStartedRoles,
  NO_SIGNAL,
  startRole,
  treeSnapshot,
} from "./claudeRoleProcessHarness.ts"
import { stubFlags, stubSpec } from "./fixtures/claudeStub.ts"

const scratch = scratchDirectories("claude-role-early-exit-")
/** Repeated starts of a launcher that exits at once: the exit lands in the window before the pid record is tracked. */
const EARLY_EXIT_STARTS = 30
const START_WAIT_MS = 10_000
const EARLY_EXIT_LAUNCHER = "#!/bin/sh\nexit 1\n"
/**
 * Bound on the whole test, against a hang rather than a slow machine: each start walks the plugin's own tree for its
 * hard links (about a quarter second idle, several times that while the full suite and other builds load the machine),
 * so the repeated starts took 7 seconds idle and passed 30 seconds under load.
 */
const EARLY_EXIT_TEST_TIMEOUT_MS = 120_000
/** The refusals an early exit can name: its exit before the identity or the start, or a closed stdin once it exited. */
const EARLY_EXIT_REFUSAL = /^refused: role (?:process exited|stdin is closed)/u

afterEach(closeStartedRoles)

test(
  "a role process that exits at once is refused each time without staying live or leaving a pid record",
  async () => {
    const root = await realpath(await scratch())
    const executable = join(root, ROLE_EXECUTABLE)
    await writeFile(executable, EARLY_EXIT_LAUNCHER)
    await chmod(executable, EXECUTABLE_MODE)
    const spec = stubSpec(root, SESSION_ID)
    const factory = createRoleProcessFactory(() => stubFlags())

    await repeatSequentially(async (attempt) => {
      const role = factory(executable)
      const message = await within(
        startRole(role, spec, NO_SIGNAL).then(
          () => "started",
          (error: unknown) => errorMessage(error),
        ),
        `start ${attempt}`,
        START_WAIT_MS,
      )
      // Every start of a process that exited is refused; a repeated start must not be refused as already live.
      expect(message).toMatch(EARLY_EXIT_REFUSAL)
      expect(message).not.toContain("already live")
      expect(await treeSnapshot(spec.stateDir)).not.toContain(PID_RECORD_FILE)
      expect(() => assertRoleNotLive(SESSION_ID)).not.toThrow()
      if (attempt + 1 >= EARLY_EXIT_STARTS) {
        return
      }
      return REPEAT
    })
  },
  EARLY_EXIT_TEST_TIMEOUT_MS,
)
