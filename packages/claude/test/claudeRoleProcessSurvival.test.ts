import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { realpath } from "node:fs/promises"
import { spawnRoleProcess } from "@makina/core/runShell.ts"
import { REPEAT, repeatSequentially } from "@makina/core/sequential.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { setsidCommand } from "@makina/core/test/newSession.ts"
import { within } from "@makina/core/test/timing.ts"
import { type ProcessIdentity, processIdentity } from "../src/roleProcessIdentity.ts"
import {
  readPidRecord,
  reapRecordedRoleProcess,
  writePidRecord,
} from "../src/roleProcessRegistry.ts"
import { identityCommandLine } from "./claudeProcessFixture.ts"

const scratch = scratchDirectories("claude-role-survival-")

/**
 * Longest the survival test may take: the reaper polls for about 5 s after SIGKILL before it reports the
 * group as surviving, and the test waits for that report.
 */
const GROUP_SURVIVAL_TEST_MS = 20_000
/** Polls, and the wait between them, for the leader to exec its sleep: until then its command line is the shell's. */
const LEADER_EXEC_POLLS = 200
const LEADER_EXEC_MS = 10

/**
 * The identity of a leader once it has exec'd its shell (its command line is the shell's, naming the
 * session), so the record matches the process that stays in the group rather than the `setsid` wrapper.
 */
function execedLeaderIdentity(pid: number, sessionId: string): Promise<ProcessIdentity> {
  const shellCommandLine = identityCommandLine(["/bin/sh", "-c", "sleep 30; :", sessionId])
  return repeatSequentially(async (attempt) => {
    const identity = await processIdentity(pid)
    if (identity?.commandLine.startsWith(shellCommandLine) === true) {
      return identity
    }
    if (attempt + 1 >= LEADER_EXEC_POLLS) {
      throw new Error(`leader ${pid} never exec'd its shell`)
    }
    await Bun.sleep(LEADER_EXEC_MS)
    return REPEAT
  })
}

test(
  "a role group still alive after SIGKILL is refused by name, and its pid record is kept",
  async () => {
    const root = await realpath(await scratch())
    const sessionId = randomUUID()
    // The role leader is a session leader forked by a stopped shell, which cannot reap it: once SIGKILL
    // stops the leader it stays a zombie in its group, and the group probe still counts a zombie as alive.
    const parent = spawnRoleProcess(
      "/bin/sh",
      ["-c", `${setsidCommand()} /bin/sh -c 'sleep 30; :' ${sessionId} & echo $!; kill -STOP $$`],
      { cwd: root, env: Object.fromEntries([["PATH", "/usr/bin:/bin"]]) },
    )
    try {
      const leaderPid = Number(
        await within(
          new Promise<string>((resolve) => {
            parent.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8").trim()))
          }),
          "leader pid",
        ),
      )
      const identity = await within(execedLeaderIdentity(leaderPid, sessionId), "leader identity")
      await writePidRecord(root, { pid: leaderPid, startTime: identity.startTime, sessionId })
      const failure = await reapRecordedRoleProcess(root).then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(String(failure)).toContain(`role process ${leaderPid} survived SIGKILL`)
      expect(await readPidRecord(root)).toBeDefined()
    } finally {
      parent.kill("SIGKILL")
    }
  },
  GROUP_SURVIVAL_TEST_MS,
)
