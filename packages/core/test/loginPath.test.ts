import { expect, test } from "bun:test"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { shellQuote } from "../src/execution.ts"
import { reloadSafeRegistry } from "../src/hostRegistry.ts"
import { withJournal } from "../src/journal.ts"
import { LOGIN_PATH_REGISTRY_KEY, loginShellPath, mergedSearchPath } from "../src/loginPath.ts"
import { proofDigest } from "../src/proofDigest.ts"
import { runShell } from "../src/runShell.ts"
import { withEnv } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { journalOfType, testJournal } from "./journalFixture.ts"
import { programStub } from "./programStub.ts"

const loginFixture = scratchDirectories("makina-login-")
/** The environment variable gates search for commands. */
const SEARCH_PATH = "PATH"
/** A search path entry only the host process has, which no login shell adds. */
const HOST_ONLY_ENTRY = "/makina-fixture/host-only/bin"

/** Run a login-shell query through the host's gate runner. */
function capture(
  directory: string,
): (command: string, timeoutMs: number) => ReturnType<typeof runShell> {
  return (command, timeoutMs) => runShell(directory, command, undefined, timeoutMs)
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

/** A value no secret pattern recognises, under a name none looks for: only the probe's own record keeps it out. */
const OPAQUE_VALUE = "opaque-value-123"
/** The search path the stand-in login shell exports. */
const STUB_LOGIN_PATH = "/login/bin:/usr/bin:/bin"
/** The environment variable that names the person's login shell. */
const LOGIN_SHELL = "SHELL"

test("the login-shell probe is journaled with its exit status and the number of variables it read, never with what they hold", async () => {
  const directory = await loginFixture()
  // Only the framed entries count. A second shell's combined stdout and stderr can include profile noise.
  const variables = [`PLAIN_NAME=${OPAQUE_VALUE}`, `${SEARCH_PATH}=${STUB_LOGIN_PATH}`]
  const bin = await programStub(
    "env",
    `[ "$1" = -0 ] || exit 1
printf '%s\\0' ${variables.map(shellQuote).join(" ")}`,
  )
  const shell = await fakeLoginShell(
    directory,
    `printf 'profile=noise\\0' >&2
export PATH=${shellQuote(bin)}
exec /bin/bash -c "$2"`,
  )
  const login = reloadSafeRegistry<{ path?: Promise<string | undefined> }>(
    LOGIN_PATH_REGISTRY_KEY,
    () => ({}),
  )
  const resolved = login.path
  login.path = undefined
  const journal = await testJournal()
  try {
    const run = await withEnv({ [LOGIN_SHELL]: shell }, () =>
      withJournal(journal, () => runShell(directory, 'printf %s "$PATH"')),
    )
    expect(run.output.startsWith(STUB_LOGIN_PATH)).toBe(true)
  } finally {
    login.path = resolved
  }
  const [probe, command] = await journalOfType(journal.directory, "shell")
  expect(probe).toMatchObject({ code: 0, variablesRead: variables.length })
  expect(String(probe?.command)).toContain("env -0")
  expect(probe).not.toHaveProperty("output")
  expect(command).toMatchObject({ workdir: directory, code: 0 })
  const files = await readdir(journal.directory, { recursive: true, withFileTypes: true })
  const texts = await Promise.all(
    files
      .filter((entry) => entry.isFile())
      .map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")),
  )
  expect(texts.length > 0).toBe(true)
  expect(texts.join("")).not.toContain(OPAQUE_VALUE)
})

const REFUSED_EXIT_CODE = 127

test("runShell keeps test-isolation refusal stubs ahead of login-shell PATH entries", async () => {
  const directory = await loginFixture()
  const result = await runShell(directory, "gh --version")
  expect(result.code).toBe(REFUSED_EXIT_CODE)
  expect(result.output).toContain("makina tests refuse to run the real gh")
})

test("a declared-input proof includes the login shell search path", async () => {
  const directory = await loginFixture()
  const gate = { name: "login", command: "true", inputs: ["input"] }
  const login = reloadSafeRegistry<{ path?: Promise<string | undefined> }>(
    LOGIN_PATH_REGISTRY_KEY,
    () => ({}),
  )
  const resolved = login.path
  try {
    login.path = Promise.resolve(STUB_LOGIN_PATH)
    const first = await proofDigest(gate, directory)
    login.path = Promise.resolve(HOST_ONLY_ENTRY)
    expect(await proofDigest(gate, directory)).not.toEqual(first)
  } finally {
    login.path = resolved
  }
})
