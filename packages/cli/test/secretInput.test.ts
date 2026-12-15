import { expect, test } from "bun:test"
import { PassThrough, Readable } from "node:stream"
import { rejectionOf } from "@makina/core/test/httpServer.ts"
import { readSecret, type SecretInput } from "../src/secretInput.ts"

const MORE_THAN_A_TOKEN = 5000

/** An output that keeps what is written to it. */
function recordingOutput(): { write: (text: string) => boolean; text: () => string } {
  let written = ""
  return {
    write: (text) => {
      written += text
      return true
    },
    text: () => written,
  }
}

/** A terminal: a stream whose keys a test sends, recording each raw mode it is put in. */
function terminal(): { input: SecretInput; keys: PassThrough; modes: boolean[] } {
  const keys = new PassThrough()
  const modes: boolean[] = []
  Object.defineProperty(keys, "isTTY", { value: true })
  const input = Object.assign(keys, {
    setRawMode: (mode: boolean) => {
      modes.push(mode)
      return keys
    },
  })
  return { input, keys, modes }
}

test("a pipe gives its first line, without echoing a prompt", async () => {
  const output = recordingOutput()
  const secret = await readSecret("token: ", Readable.from(["ghp_abc\nsecond line\n"]), output)
  expect(secret).toBe("ghp_abc")
  expect(output.text()).toBe("")
})

test("a pipe holding more than a token can is refused", async () => {
  const huge = Readable.from(["x".repeat(MORE_THAN_A_TOKEN)])
  const { message } = (await rejectionOf(
    readSecret("t: ", huge, recordingOutput()),
    "pipe",
  )) as Error
  expect(message).toBe("refused: what was piped in is too long to be a token")
})

test("a terminal is read key by key in raw mode, edited with Backspace, and ended by Enter", async () => {
  const { input, keys, modes } = terminal()
  const output = recordingOutput()
  const reading = readSecret("token: ", input, output)
  keys.write("ab")
  keys.write("\u007fc")
  keys.write("d\r")
  expect(await reading).toBe("acd")
  expect(modes).toEqual([true, false])
  expect(output.text()).toBe("token: \n")
  expect(output.text()).not.toContain("acd")
})

test("Ctrl-C on a terminal cancels, stores nothing and leaves raw mode", async () => {
  const { input, keys, modes } = terminal()
  const reading = readSecret("token: ", input, recordingOutput())
  keys.write("secret\u0003")
  const { message } = (await rejectionOf(reading, "terminal")) as Error
  expect(message).toBe("refused: cancelled; nothing was stored")
  expect(message).not.toContain("secret")
  expect(modes).toEqual([true, false])
})

test("a terminal given more than a token can is refused, never cut short, and leaves raw mode", async () => {
  const { input, keys, modes } = terminal()
  const reading = readSecret("token: ", input, recordingOutput())
  keys.write(`${"x".repeat(MORE_THAN_A_TOKEN)}\r`)
  const { message } = (await rejectionOf(reading, "terminal")) as Error
  expect(message).toBe("refused: what was typed is too long to be a token")
  expect(modes).toEqual([true, false])
})

test("a terminal stream ending or erroring before Enter settles cleanly and restores raw mode", async () => {
  const ended = terminal()
  const readingEnd = readSecret("token: ", ended.input, recordingOutput())
  ended.keys.end()
  const { message } = (await rejectionOf(readingEnd, "ended terminal")) as Error
  expect(message).toBe("refused: cancelled; nothing was stored")
  expect(ended.modes).toEqual([true, false])

  const errored = terminal()
  const readingErr = readSecret("token: ", errored.input, recordingOutput())
  errored.keys.destroy(new Error("EIO"))
  const err = (await rejectionOf(readingErr, "errored terminal")) as Error
  expect(err.message).toBe("EIO")
  expect(errored.modes).toEqual([true, false])
})
