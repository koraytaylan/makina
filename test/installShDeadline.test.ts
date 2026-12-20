/** The standalone release installer bounds its network-dependent subprocesses and cleans up their jobs. */
import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { shellQuote } from "@makina/core/execution.ts"
import { PATH_KEY } from "@makina/core/externalKeys.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { programStub } from "@makina/core/test/programStub.ts"
import { GONE_POLL, printedPid, processGone } from "@makina/core/test/runShellFixtures.ts"
import { pollUntil, STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import {
  fixture,
  install,
  leftIn,
  machine,
  publish,
  SCRIPT,
  SCRIPT_TEST_MS,
  wanting,
} from "./installShHarness.ts"

/** Bound the runner's clock in the fixture, leaving longer than this for the stub commands to start. */
const TEST_DEADLINE_MS = 1000
const PID_LINE = /^\d+\r?$/u

async function stalledCommands() {
  const directory = await fixture()
  const preload = join(directory, "clock.ts")
  const survived = join(directory, "finished")
  await writeFile(
    preload,
    `const real = globalThis.setTimeout;
globalThis.setTimeout = (callback, delay, ...args) => real(callback, Math.min(delay, ${TEST_DEADLINE_MS}), ...args);`,
  )
  const stall = `(sleep 4; touch ${shellQuote(survived)}) &\nprintf "%s\\n" "$!" >&2\nwait "$!"`
  const git = await programStub("git", stall)
  const bun = await programStub(
    "bun",
    `if [ "$1" = install ]; then
${stall}
exit 1
fi
exec ${shellQuote(process.execPath)} --preload ${shellQuote(preload)} "$@"`,
  )
  const variables = Object.fromEntries([
    [PATH_KEY, [bun, git, hostEnvironment()[PATH_KEY]].join(":")],
  ])
  return { variables, survived }
}

test(
  "a stalled develop tag listing fails on its deadline, kills its jobs and leaves no temporary folder",
  async () => {
    const mirror = await fixture()
    const { variables, survived } = await stalledCommands()
    const run = await install(mirror, {
      variables: { ...variables, ...wanting("develop") },
      piped: await readFile(SCRIPT, "utf8"),
    })
    expect(run.stderr).toContain("git timed out")
    expect(run.stderr).toContain("could not list the releases")
    const pid = printedPid(run.stderr.split("\n").find((line) => PID_LINE.test(line)) ?? "")
    expect(await pollUntil(() => processGone(pid), GONE_POLL)).toBe(true)
    expect(await Bun.file(survived).exists()).toBe(false)
    expect(run.stdout).not.toContain("stub")
    expect(run.code).not.toBe(0)
    expect(run.left).toEqual([])
  },
  SCRIPT_TEST_MS,
)

test(
  "a stalled release dependency install fails on its deadline, kills its jobs and leaves no temporary folder",
  async () => {
    const mirror = await fixture()
    await publish(mirror, join("latest", "download"), "latest")
    const { variables, survived } = await stalledCommands()
    const run = await install(mirror, { variables, piped: await readFile(SCRIPT, "utf8") })
    expect(run.stderr).toContain("bun timed out")
    expect(run.stderr).toContain("could not install makina's dependencies")
    expect(await pollUntil(() => processGone(printedPid(run.stderr)), GONE_POLL)).toBe(true)
    expect(await Bun.file(survived).exists()).toBe(false)
    expect(run.stdout).not.toContain("stub")
    expect(run.code).not.toBe(0)
    expect(run.left).toEqual([])
  },
  SCRIPT_TEST_MS,
)

test(
  "interrupting the terminal while installing dependencies ends the install and its jobs and removes the temporary folder",
  async () => {
    const mirror = await fixture()
    await publish(mirror, join("latest", "download"), "latest")
    const { home, temporary, env } = await machine(mirror)
    const { variables, survived } = await stalledCommands()
    const decoder = new TextDecoder()
    let output = ""
    let pid: number | undefined
    const child = Bun.spawn(["/bin/sh", SCRIPT], {
      cwd: home,
      env: { ...env, ...variables },
      terminal: {
        data: (terminal, data) => {
          output += decoder.decode(data, { stream: true })
          const line = output
            .split("\n")
            .slice(0, -1)
            .find((part) => PID_LINE.test(part))
          if (pid === undefined && line !== undefined) {
            pid = printedPid(line)
            terminal.write("\x03")
          }
        },
      },
    })
    try {
      expect(await within(child.exited, "the interrupted install", STEP_WAIT_MS)).not.toBe(0)
    } finally {
      child.kill()
      child.terminal?.close()
    }
    expect(pid).toBeDefined()
    expect(output).toContain("interrupted by SIGINT")
    expect(await pollUntil(() => pid !== undefined && processGone(pid), GONE_POLL)).toBe(true)
    expect(await Bun.file(survived).exists()).toBe(false)
    expect(output).not.toContain("stub")
    expect(await leftIn(temporary)).toEqual([])
  },
  SCRIPT_TEST_MS,
)
