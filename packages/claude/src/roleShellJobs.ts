/**
 * The record a role's sandboxed shell keeps of every command it runs, so a role can see and stop its own commands.
 * Each Bash call runs in its own process namespace with a private `/tmp`, and a role has no TaskStop, so once Claude
 * Code moves a command past its timeout to the background, `ps`, `pkill` and the output file Claude Code names are all
 * out of the role's reach. The record lives in the role's writable build directory, which every call of the role sees.
 */

import { dirname, join } from "node:path"
import { BASH_PROGRAM, shellQuote } from "@makina/core/execution.ts"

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
  if [ "$(cat -- "\${dir}state" 2>/dev/null)" = running ] && flock -n "\${dir}lock" true 2>/dev/null; then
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
job=
for attempt in 1 2 3; do
  candidate="$jobs/$(date -u +%Y%m%dT%H%M%S.%NZ)-$RANDOM"
  if mkdir -- "$candidate" 2>/dev/null; then job=$candidate; break; fi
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
  while sleep ${STOP_POLL_SECONDS}; do
    if [ -e "$job/stop" ]; then
      echo stopped >"$job/state"
      if [ "$(cat /proc/1/comm 2>/dev/null)" = bwrap ]; then kill -KILL -1; else kill -KILL 0; fi
    fi
  done
) 9>&- &
watcher=$!
${BASH_PROGRAM} -c "$command"
status=$?
kill "$watcher" 2>/dev/null
echo "exit $status" >"$job/state"
exit "$status"`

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

/** `command` run by the recording shell, which records it as one job under `jobs`. */
function recordedShellCommand(command: string, jobs: string): string {
  return `exec ${shellQuote(BASH_PROGRAM)} -c ${shellQuote(RECORDER)} ${RECORDER_NAME} ${shellQuote(jobs)} ${shellQuote(command)}`
}

/** What every Claude Code role is told about its shell, in its system prompt. */
const ROLE_SHELL_GUIDANCE =
  "Each Bash call runs in its own sandbox: ps, pgrep and pkill see only that call's processes, never a command an " +
  "earlier call started, its /tmp is private, and TaskStop is not available to you. Every command you run is recorded " +
  `under $${SHELL_JOBS_VARIABLE}/<job>/: command, started and state (running, exit <status>, stopped or killed). ` +
  "A command that outlives its Bash timeout keeps running in the background, where you cannot read its output, and " +
  `$TMPDIR is emptied after every call, so send a long command's output to $${SHELL_JOB_VARIABLE}/output, the ` +
  "command's own job directory, and read it from there in later calls. Read what still runs with " +
  `grep . $${SHELL_JOBS_VARIABLE}/*/state, never start a second copy of a command that is still running, and stop ` +
  `one by creating its stop file (touch $${SHELL_JOBS_VARIABLE}/<job>/stop), which ends it within seconds.`

export {
  MAX_KEPT_SHELL_JOBS,
  ROLE_SHELL_GUIDANCE,
  recordedShellCommand,
  SHELL_JOB_VARIABLE,
  SHELL_JOBS_DIRECTORY,
  SHELL_JOBS_VARIABLE,
  shellJobsDirectory,
}
