/**
 * The record a role's sandboxed shell keeps of every command it runs, so a role can see and stop its own commands.
 * Each Bash call runs in its own process namespace with a private `/tmp`, and a role has no TaskStop, so once Claude
 * Code moves a command past its timeout to the background, `ps`, `pkill` and the output file Claude Code names are all
 * out of the role's reach. The record lives in the role's writable build directory, which every call of the role sees.
 * On macOS a call has no process namespace and no `/proc`: its Seatbelt sandbox refuses the process list and every
 * signal to a process outside it, so the record is likewise the one way a role sees and stops an earlier command.
 */

import { dirname, join } from "node:path"
import { BASH_PROGRAM, shellQuote } from "@makina/core/execution.ts"
import { type HostPlatform, hostPlatform } from "@makina/core/hostPlatform.ts"

/** The variable a role's shell reads the record's directory from. */
const SHELL_JOBS_VARIABLE = "MAKINA_SHELL_JOBS"

/** The variable naming the running command's own job directory, where it may keep output that outlives the call. */
const SHELL_JOB_VARIABLE = "MAKINA_SHELL_JOB"

/** The record's directory name inside the role's build directory (the parent of its `TMPDIR`). */
const SHELL_JOBS_DIRECTORY = "shell-jobs"

/** Finished jobs kept beyond the newest; older finished ones are removed when a command starts. */
const MAX_KEPT_SHELL_JOBS = 32

/** Seconds between a job's looks for its stop file. */
const STOP_POLL_SECONDS = 2

/** The `$0` of the recording shell, as `ps` inside the call shows it. */
const RECORDER_NAME = "makina-shell-job"

/**
 * The recording shell. A job's lock is held from before its state reads `running` until the command ends, so a job
 * whose state reads `running` while its lock is free was killed; each start corrects those states first, so any call
 * reads true states. The command keeps the call's own streams untouched, so its output still returns as before. A
 * stop file ends the job: inside the role's sandbox, whose first process is bubblewrap, by
 * killing every process of the call's namespace, and elsewhere its own process group.
 */
const RECORDER = `jobs=$1 command=$2
export ${SHELL_JOBS_VARIABLE}="$jobs"
mkdir -p -- "$jobs" 2>/dev/null
for dir in "$jobs"/*/; do
  state=
  [ -f "\${dir}state" ] && read -r state <"\${dir}state" 2>/dev/null
  if [ "$state" = running ] && flock -n "\${dir}lock" true 2>/dev/null; then
    echo killed >"\${dir}state"
  fi
done
set -- "$jobs"/*/
count=$#
for dir; do
  [ "$count" -lt ${MAX_KEPT_SHELL_JOBS} ] && break
  if [ -d "$dir" ] && flock -n "\${dir}lock" true 2>/dev/null; then rm -rf -- "$dir"; fi
  count=$((count - 1))
done
ts=$(date -u +%Y%m%dT%H%M%S.%NZ)
seq=0
for existing in "$jobs"/"$ts"-*/; do
  [ -d "$existing" ] && seq=$((seq + 1))
done
job=
for attempt in 1 2 3; do
  printf -v tag '%04d-%05d' "$seq" "$RANDOM"
  candidate="$jobs/$ts-$tag"
  if mkdir -- "$candidate" 2>/dev/null; then job=$candidate; break; fi
  seq=$((seq + 1))
done
if [ -z "$job" ] || ! exec 9>"$job/lock" || ! flock 9; then
  echo "makina: this command is not recorded in $jobs" >&2
  exec ${BASH_PROGRAM} -c "$command"
fi
printf '%s\\n' "$command" >"$job/command"
date -u +%Y-%m-%dT%H:%M:%SZ >"$job/started"
echo running >"$job/state"
export ${SHELL_JOB_VARIABLE}="$job"
(
  trap 'kill "$sp" 2>/dev/null; exit 0' TERM
  while sleep ${STOP_POLL_SECONDS} & sp=$!; wait "$sp"; do
    if [ -e "$job/stop" ]; then
      echo stopped >"$job/state"
      if [ "$(cat /proc/1/comm 2>/dev/null)" = bwrap ]; then kill -KILL -1; else kill -KILL 0; fi
    fi
  done
) 9>&- </dev/null >/dev/null 2>&1 &
watcher=$!
${BASH_PROGRAM} -c "$command"
status=$?
kill "$watcher" 2>/dev/null
wait "$watcher" 2>/dev/null
echo "exit $status" >"$job/state"
exit "$status"`

/** macOS's lock program, by its absolute path: it holds a lock on a file while the command it is given runs. */
const LOCK_PROGRAM = "/usr/bin/lockf"

/** The `$0` of the shell the lock program runs on macOS. */
const RUNNER_NAME = "makina-shell-run"

/**
 * The second half of the macOS recording shell, which the lock program runs while it holds the job's lock: the
 * job's state reads `running` only under that lock. A stop file ends the job by killing the call's process
 * group. The sandbox refuses the signal to every process outside it, so the shell that started the sandbox
 * survives and passes the status on, and a process that left the group (through `setsid`) is not ended.
 * The watcher is awaited once it is killed, with the shell's report of its end discarded: the system's Bash
 * otherwise writes that report into the command's own error output.
 */
const SEATBELT_RUNNER = `command=$1 job=$${SHELL_JOB_VARIABLE}
printf '%s\\n' "$command" >"$job/command"
date -u +%Y-%m-%dT%H:%M:%SZ >"$job/started"
echo running >"$job/state"
(
  trap 'kill "$sp" 2>/dev/null; exit 0' TERM
  while sleep ${STOP_POLL_SECONDS} & sp=$!; wait "$sp"; do
    if [ -e "$job/stop" ]; then
      echo stopped >"$job/state"
      kill -KILL 0
    fi
  done
) </dev/null >/dev/null 2>&1 &
watcher=$!
${BASH_PROGRAM} -c "$command"
status=$?
kill "$watcher" 2>/dev/null
wait "$watcher" 2>/dev/null
echo "exit $status" >"$job/state"
exit "$status"`

/**
 * The recording shell on macOS, which has neither `flock` nor `/proc`: the same record, kept with the system's
 * lock program. A job whose state reads `running` while its lock is free was killed, and each start corrects
 * those states first. The lock program holds the job's lock for as long as the command runs and passes its
 * status on; the lock is released when the call's processes are killed.
 */
const SEATBELT_RECORDER = `jobs=$1 command=$2
export ${SHELL_JOBS_VARIABLE}="$jobs"
mkdir -p -- "$jobs" 2>/dev/null
unlocked() { ${LOCK_PROGRAM} -k -s -t 0 "$1" /usr/bin/true 2>/dev/null; }
for dir in "$jobs"/*/; do
  state=
  [ -f "\${dir}state" ] && read -r state <"\${dir}state" 2>/dev/null
  if [ "$state" = running ] && unlocked "\${dir}lock"; then
    echo killed >"\${dir}state"
  fi
done
set -- "$jobs"/*/
count=$#
for dir; do
  [ "$count" -lt ${MAX_KEPT_SHELL_JOBS} ] && break
  if [ -d "$dir" ] && unlocked "\${dir}lock"; then rm -rf -- "$dir"; fi
  count=$((count - 1))
done
ts=$(date -u +%Y%m%dT%H%M%SZ)
seq=0
for existing in "$jobs"/"$ts"-*/; do
  [ -d "$existing" ] && seq=$((seq + 1))
done
job=
for attempt in 1 2 3; do
  printf -v tag '%04d-%05d' "$seq" "$RANDOM"
  candidate="$jobs/$ts-$tag"
  if mkdir -- "$candidate" 2>/dev/null; then job=$candidate; break; fi
  seq=$((seq + 1))
done
if [ -z "$job" ] || ! : >"$job/lock"; then
  echo "makina: this command is not recorded in $jobs" >&2
  exec ${BASH_PROGRAM} -c "$command"
fi
export ${SHELL_JOB_VARIABLE}="$job"
exec ${LOCK_PROGRAM} -k -s "$job/lock" ${BASH_PROGRAM} -c ${shellQuote(SEATBELT_RUNNER)} ${RUNNER_NAME} "$command"`

/** The record directory of a role whose shell environment is `environment`, or undefined when it names no `TMPDIR`. */
function shellJobsDirectory(
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const scratch = environment.TMPDIR
  if (scratch === undefined || scratch === "") {
    return undefined
  }
  return join(dirname(scratch), SHELL_JOBS_DIRECTORY)
}

/** `command` run by the recording shell of `platform`, which records it as one job under `jobs`. */
function recordedShellCommand(
  command: string,
  jobs: string,
  platform: HostPlatform = hostPlatform(),
): string {
  let recorder = RECORDER
  if (platform === "macos") {
    recorder = SEATBELT_RECORDER
  }
  return `exec ${shellQuote(BASH_PROGRAM)} -c ${shellQuote(recorder)} ${RECORDER_NAME} ${shellQuote(jobs)} ${shellQuote(command)}`
}

/** What a Claude Code role is told about its shell on macOS, where Seatbelt sandboxes it. */
const SEATBELT_SHELL_GUIDANCE =
  "Each Bash call runs in its own sandbox: ps, pgrep and pkill do not work in it and it cannot signal a command an " +
  "earlier call started, /tmp and your home directory are not writable (write under $TMPDIR, which is kept between " +
  "calls), and TaskStop is not available to you. Every command you run is recorded " +
  `under $${SHELL_JOBS_VARIABLE}/<job>/: command, started and state (running, exit <status>, stopped or killed). ` +
  "A command that outlives its Bash timeout keeps running in the background, where you cannot read its output, " +
  `so send a long command's output to $${SHELL_JOB_VARIABLE}/output, the ` +
  "command's own job directory, and read it from there in later calls. Read what still runs with " +
  `grep . $${SHELL_JOBS_VARIABLE}/*/state, never start a second copy of a command that is still running, and stop ` +
  `one by creating its stop file (touch $${SHELL_JOBS_VARIABLE}/<job>/stop), which ends it within seconds.`

/** What a Claude Code role is told about its shell where bubblewrap sandboxes it. */
const BUBBLEWRAP_SHELL_GUIDANCE =
  "Each Bash call runs in its own sandbox: ps, pgrep and pkill see only that call's processes, never a command an " +
  "earlier call started, its /tmp is private, and TaskStop is not available to you. Every command you run is recorded " +
  `under $${SHELL_JOBS_VARIABLE}/<job>/: command, started and state (running, exit <status>, stopped or killed). ` +
  "A command that outlives its Bash timeout keeps running in the background, where you cannot read its output, and " +
  `$TMPDIR is emptied after every call, so send a long command's output to $${SHELL_JOB_VARIABLE}/output, the ` +
  "command's own job directory, and read it from there in later calls. Read what still runs with " +
  `grep . $${SHELL_JOBS_VARIABLE}/*/state, never start a second copy of a command that is still running, and stop ` +
  `one by creating its stop file (touch $${SHELL_JOBS_VARIABLE}/<job>/stop), which ends it within seconds.`

/** What a Claude Code role is told about its shell on `platform`. */
function roleShellGuidance(platform: HostPlatform): string {
  if (platform === "macos") {
    return SEATBELT_SHELL_GUIDANCE
  }
  return BUBBLEWRAP_SHELL_GUIDANCE
}

/** What every Claude Code role is told about its shell, in its system prompt, on this platform. */
const ROLE_SHELL_GUIDANCE = roleShellGuidance(hostPlatform())

export {
  MAX_KEPT_SHELL_JOBS,
  ROLE_SHELL_GUIDANCE,
  recordedShellCommand,
  SHELL_JOBS_DIRECTORY,
  shellJobsDirectory,
}
