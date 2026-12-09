/**
 * Runs a role's rewritten Bash command as Claude Code's shell does, under a deadline that ends all it started, and
 * tells when every process of a marked command has ended.
 */
import { BASH_PROGRAM } from "@makina/core/execution.ts"
import { signalProcessGroup } from "@makina/core/processGroup.ts"

/** How long a rewritten command may run: below the suite's 20 s per-test limit, so its own error names a hang. */
const COMMAND_DEADLINE_MS = 15_000

/**
 * Runs a rewritten Bash command as Claude Code's shell does: `bash -c` in the role's checkout, in a process group of
 * its own. Past {@link COMMAND_DEADLINE_MS} the whole group is killed, so nothing it started holds its output open,
 * and the run fails naming the command.
 */
async function runCommand(command: string, cwd: string) {
  const child = Bun.spawn([BASH_PROGRAM, "-c", command], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  })
  let timedOut = false
  const deadline = setTimeout(() => {
    timedOut = true
    signalProcessGroup(child.pid, "SIGKILL")
  }, COMMAND_DEADLINE_MS)
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    const code = await child.exited
    if (timedOut) {
      throw new Error(`the command ran past ${COMMAND_DEADLINE_MS} ms and was killed: ${command}`)
    }
    return { code, stdout, stderr }
  } finally {
    clearTimeout(deadline)
  }
}

/**
 * Whether no process on the host still carries `marker` in its command line. A command that starts with `: <marker>`
 * carries it in every shell that runs it, so this holds only once each has ended, after any write it would make.
 */
function noProcessCarries(marker: string): boolean {
  return (
    Bun.spawnSync(["pgrep", "-f", marker], { stdout: "ignore", stderr: "ignore" }).exitCode === 1
  )
}

export { noProcessCarries, runCommand }
