import { expect, test } from "bun:test"
import {
  DISPLAY_KEY,
  PATH_KEY,
  SSH_CLIENT_KEY,
  SSH_CONNECTION_KEY,
  SSH_TTY_KEY,
} from "../src/externalKeys.ts"
import type { HostPlatform } from "../src/hostPlatform.ts"
import type { ProgramOptions, ProgramRun } from "../src/runProgram.ts"
import { askSecret, type SecretPromptPorts } from "../src/securePrompt.ts"
import { programStub } from "./programStub.ts"

const PROMPT = { title: 'a "title"', message: "Enter it. \\ done" }
const SECRET = "ghp_exampleSecret"

interface Call {
  readonly executable: string
  readonly args: readonly string[]
  readonly options: ProgramOptions
}

function ports(
  platform: HostPlatform,
  answer: ProgramRun,
): { ports: SecretPromptPorts; calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    ports: {
      platform: () => platform,
      loginPath: () => Promise.resolve(""),
      run: (executable, args, options) => {
        calls.push({ executable, args, options })
        return Promise.resolve(answer)
      },
    },
  }
}

const exited = (code: number, stdout = "", stderr = ""): ProgramRun => ({
  ended: "exited",
  code,
  stdout,
  stderr,
})

test("macOS: a dialog with a hidden answer is shown by osascript, its text escaped, and the first line is the secret", async () => {
  const { ports: fake, calls } = ports("macos", exited(0, `${SECRET}\n`))
  expect(await askSecret(PROMPT, {}, fake)).toBe(SECRET)
  expect(calls[0]?.executable).toBe("/usr/bin/osascript")
  expect(calls[0]?.args[0]).toBe("-e")
  expect(calls[0]?.args[1]).toContain('"Enter it. \\\\ done"')
  expect(calls[0]?.args[1]).toContain('with title "a \\"title\\""')
  expect(calls[0]?.args[1]).toContain("with hidden answer")
  expect(calls.flatMap((call) => call.args).join(" ")).not.toContain(SECRET)
})

test("macOS: Cancel, a session with no window to show a dialog in and a failed run all give no secret", async () => {
  const cancelled = ports("macos", exited(1, "", "execution error: User canceled. (-128)"))
  expect(await askSecret(PROMPT, {}, cancelled.ports)).toBeUndefined()
  const remote = ports(
    "macos",
    exited(1, "", "execution error: No user interaction allowed. (-1713)"),
  )
  expect(await askSecret(PROMPT, {}, remote.ports)).toBeUndefined()
  const failed = ports("macos", { ended: "failed", reason: "timed out" })
  expect(await askSecret(PROMPT, {}, failed.ports)).toBeUndefined()
})

test("Linux: zenity's hidden entry is shown on a display, else kdialog's, and none without a display", async () => {
  const zenity = await programStub("zenity", "exit 0")
  const fake = ports("linux", exited(0, `${SECRET}\n`))
  const desktop = { [PATH_KEY]: zenity, [DISPLAY_KEY]: ":0" }
  expect(await askSecret(PROMPT, desktop, fake.ports)).toBe(SECRET)
  expect(fake.calls[0]?.args).toEqual([
    "--entry",
    "--hide-text",
    "--title",
    PROMPT.title,
    "--text",
    PROMPT.message,
  ])
  expect(fake.calls[0]?.options.variables[DISPLAY_KEY]).toBe(":0")
  const kdialog = await programStub("kdialog", "exit 0")
  const kde = ports("linux", exited(0, `${SECRET}\n`))
  await askSecret(PROMPT, { [PATH_KEY]: kdialog, [DISPLAY_KEY]: ":0" }, kde.ports)
  expect(kde.calls[0]?.args).toEqual(["--password", PROMPT.message, "--title", PROMPT.title])
  const headless = ports("linux", exited(0, SECRET))
  expect(await askSecret(PROMPT, { [PATH_KEY]: zenity }, headless.ports)).toBeUndefined()
  expect(
    await askSecret(PROMPT, { [DISPLAY_KEY]: ":0", [PATH_KEY]: "" }, headless.ports),
  ).toBeUndefined()
  expect(headless.calls).toEqual([])
})

test("another system has no prompt", async () => {
  const fake = ports("windows", exited(0, SECRET))
  expect(await askSecret(PROMPT, {}, fake.ports)).toBeUndefined()
  expect(fake.calls).toEqual([])
})

test("macOS: an SSH session skips osascript and returns no secret immediately", async () => {
  await Promise.all(
    [SSH_CONNECTION_KEY, SSH_CLIENT_KEY, SSH_TTY_KEY].map(async (key) => {
      const fake = ports("macos", exited(0, `${SECRET}\n`))
      expect(await askSecret(PROMPT, { [key]: "1" }, fake.ports)).toBeUndefined()
      expect(fake.calls).toEqual([])
    }),
  )
})
