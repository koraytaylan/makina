import { afterEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import process from "node:process"
import { signalProcessGroup } from "@makina/core/processGroup.ts"
import { spawnRoleProcess } from "@makina/core/runShell.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { processIdentity } from "../src/roleProcessIdentity.ts"
import {
  readPidRecord,
  reapRecordedRoleProcess,
  writePidRecord,
} from "../src/roleProcessRegistry.ts"
import { childExit } from "./claudeRoleProcessHarness.ts"

const scratch = scratchDirectories("claude-role-settle-")

/**
 * A Perl parent that makes a role group, then puts a new member into it once the first signal has landed. The
 * leader, `sh` naming the session as its `$0`, leads a group of its own and holds a pipe with its `sleep`; when
 * a signal to the group has killed both, the pipe ends, and the parent starts a process that joins the group
 * and becomes `sleep 33`. The parent leaves the killed leader a zombie until the joiner has joined, so the group
 * is never empty in between: a reap that signals the group only once finds it alive for good.
 */
const LATE_JOINER = `
use strict; use warnings; use Fcntl;
my ($sid, $leaderFile, $joinerFile) = @ARGV;
pipe(my $held, my $holder) or die "pipe: $!";
my $leader = fork() // die "fork: $!";
if ($leader == 0) {
  close $held; setpgrp(0, 0) or die "setpgrp: $!";
  fcntl($holder, F_SETFD, 0) or die "fcntl: $!";
  exec "/bin/sh", "-c", "sleep 32; :", $sid or die "exec: $!";
}
close $holder;
open(my $lf, ">", $leaderFile) or die "open: $!"; print $lf "$leader\\n"; close $lf;
my $byte; sysread($held, $byte, 1);
pipe(my $joined, my $joining) or die "pipe: $!";
my $joiner = fork() // die "fork: $!";
if ($joiner == 0) {
  close $joined; setpgrp(0, $leader) or die "join: $!";
  open(my $jf, ">", $joinerFile) or die "open: $!"; print $jf "$$\\n"; close $jf;
  close $joining; exec "/bin/sleep", "33" or die "exec: $!";
}
close $joining; sysread($joined, $byte, 1);
waitpid($leader, 0); waitpid($joiner, 0);
`

/** Polls, about five seconds, for a pid file the fixture writes and for the leader to name its session. */
const FIXTURE_BUDGET = { attempts: 500, intervalMs: 10 }
/** Bound on the test: the fixture's polls, then a reap whose group settles within its own named bound. */
const SETTLE_TEST_TIMEOUT_MS = 20_000
/** Bound on the reap alone, past its settle bound. */
const REAP_TIMEOUT_MS = 10_000

type Spawned = ReturnType<typeof spawnRoleProcess>

/** Fixture parents and the role groups they made, ended after each test whatever its outcome. */
const started: { parent: Spawned; exited: Promise<unknown>; group: number }[] = []

afterEach(async () => {
  await forEachSequentially(started.splice(0), async ({ parent, exited, group }) => {
    if (group > 0) {
      signalProcessGroup(group, "SIGKILL")
    }
    signalProcessGroup(parent.pid ?? 0, "SIGKILL")
    await within(exited, "fixture parent exit")
  })
})

/** The pid a fixture writes to `file`, once the file holds a whole line; 0 when it never does. */
async function writtenPid(file: string): Promise<number> {
  const read = (): string => {
    try {
      return readFileSync(file, "utf8")
    } catch {
      return ""
    }
  }
  if (!(await pollUntil(() => read().endsWith("\n"), FIXTURE_BUDGET))) {
    return 0
  }
  return Number(read())
}

/** Whether no process has the pid `pid` any longer, a zombie included. */
function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}

test(
  "a member that joins a reaped group after its first SIGKILL is signalled again, so the reap completes",
  async () => {
    const root = await scratch()
    const sessionId = randomUUID()
    const leaderFile = join(root, "leader")
    const joinerFile = join(root, "joiner")
    const parent = spawnRoleProcess(
      "/usr/bin/perl",
      ["-e", LATE_JOINER, sessionId, leaderFile, joinerFile],
      { cwd: root, env: Object.fromEntries([["PATH", "/usr/bin:/bin"]]) },
    )
    const fixture = { parent, exited: childExit(parent), group: 0 }
    started.push(fixture)
    const leader = await writtenPid(leaderFile)
    expect(leader).toBeGreaterThan(0)
    fixture.group = leader
    const named = await pollUntil(
      async () => (await processIdentity(leader))?.commandLine.includes(sessionId) === true,
      FIXTURE_BUDGET,
    )
    expect(named).toBe(true)
    const identity = await within(processIdentity(leader), "leader identity")
    await writePidRecord(root, { pid: leader, startTime: identity?.startTime ?? "", sessionId })
    const reaping = reapRecordedRoleProcess(root)
    const joiner = await writtenPid(joinerFile)
    expect(joiner).toBeGreaterThan(0)
    expect(await within(reaping, "the reap", REAP_TIMEOUT_MS)).toBe("reaped")
    expect(processGone(joiner)).toBe(true)
    expect(await readPidRecord(root)).toBeUndefined()
  },
  SETTLE_TEST_TIMEOUT_MS,
)
