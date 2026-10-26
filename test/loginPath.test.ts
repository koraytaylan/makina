import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { loginShellPath, mergedSearchPath } from "../src/loginPath.ts"
import { runShell } from "../src/runShell.ts"
import { withEnv } from "./env.ts"
import { scratchDirectories } from "./execution.ts"

const loginFixture = scratchDirectories("makina-login-")
/** The environment variable gates search for commands. */
const SEARCH_PATH = "PATH"
/** A search path entry only the host process has, which no login shell adds. */
const HOST_ONLY_ENTRY = "/makina-fixture/host-only/bin"

/** Run a login-shell query through the host's gate runner, as production does. */
function capture(directory: string): (command: string, timeoutMs: number) => Promise<string> {
  return (command, timeoutMs) =>
    runShell(directory, command, undefined, timeoutMs).then(({ output }) => output)
}

/** Permission bits of an executable fixture script. */
const EXECUTABLE_MODE = 0o755

/** Write an executable stand-in for a login shell whose `body` receives `-ilc <command>` as arguments. */
async function fakeLoginShell(directory: string, body: string): Promise<string> {
  const shell = join(directory, "login-shell")
  await writeFile(shell, `#!/bin/bash\n${body}\n`, { mode: EXECUTABLE_MODE })
  return shell
}

test("the login shell's PATH is read from its interactive login environment", async () => {
  const directory = await loginFixture()
  const shell = await fakeLoginShell(
    directory,
    'echo "profile noise $PATH" >&2; export PATH=/login/bin:/usr/bin:/bin; exec /bin/bash -c "$2"',
  )
  expect(await loginShellPath(shell, capture(directory))).toBe("/login/bin:/usr/bin:/bin")
})

test("a login shell that answers nothing yields no PATH, so the process PATH stays in force", async () => {
  const directory = await loginFixture()
  const shell = await fakeLoginShell(directory, "echo broken profile; exit 1")
  expect(await loginShellPath(shell, capture(directory))).toBeUndefined()
  expect(await loginShellPath(join(directory, "missing-shell"), capture(directory))).toBeUndefined()
})

test("the merged search path keeps the login order and appends only missing process entries", () => {
  expect(mergedSearchPath("/login/bin:/usr/bin::/bin", "/usr/bin:/service/bin:/login/bin")).toBe(
    "/login/bin:/usr/bin:/bin:/service/bin",
  )
})

test("gates search the host process PATH's entries after the login shell's", async () => {
  const directory = await loginFixture()
  const result = await withEnv({ [SEARCH_PATH]: HOST_ONLY_ENTRY }, () =>
    runShell(directory, 'printf %s "$PATH"'),
  )
  const searched = result.output.split(delimiter)
  expect(searched).toContain(HOST_ONLY_ENTRY)
  expect(searched.indexOf(HOST_ONLY_ENTRY)).toBe(searched.length - 1)
})
