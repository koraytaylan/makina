/**
 * Reads a secret from the terminal without echoing it, or from a pipe (`echo $TOKEN | makina auth
 * login github`). Nothing read is printed, logged or kept: the caller gets the text and nothing else does.
 */
import type { Readable, Writable } from "node:stream"
import { refusalOf } from "@makina/core/errorMessage.ts"

/** What a secret is read from: a stream that may be a terminal, which then reads a key at a time. */
type SecretInput = Readable &
  Partial<Pick<NodeJS.ReadStream, "isTTY">> & { readonly setRawMode?: (mode: boolean) => unknown }

/** The keys that end or edit what is typed. */
const ENTER_KEYS = new Set(["\r", "\n", "\u0004"])
const CANCEL_KEY = "\u0003"
const BACKSPACE_KEYS = new Set(["\u007f", "\b"])
/** The most a secret may hold: far above any token, so a stray paste cannot grow without bound. */
const MAX_SECRET_CHARACTERS = 4096
const LINE_BREAK = /\r?\n/u

/** Reads every chunk of a pipe and answers its first line. */
async function pipedSecret(input: SecretInput): Promise<string> {
  input.setEncoding("utf8")
  let text = ""
  for await (const chunk of input) {
    text += String(chunk)
    if (text.length > MAX_SECRET_CHARACTERS) {
      throw new Error(refusalOf("what was piped in is too long to be a token"))
    }
  }
  return text.split(LINE_BREAK)[0] ?? ""
}

/** What the keys typed so far come to once `keys` are applied: still typing, done, cancelled, or too long. */
function typedSoFar(
  typed: string,
  keys: string,
): { readonly state: "typing" | "done" | "cancelled" | "too long"; readonly typed: string } {
  let text = typed
  for (const key of keys) {
    if (key === CANCEL_KEY) {
      return { state: "cancelled", typed: "" }
    }
    if (ENTER_KEYS.has(key)) {
      return { state: "done", typed: text }
    }
    if (BACKSPACE_KEYS.has(key)) {
      text = text.slice(0, -1)
    } else if (text.length < MAX_SECRET_CHARACTERS) {
      text += key
    } else {
      return { state: "too long", typed: "" }
    }
  }
  return { state: "typing", typed: text }
}

/** Reads keys from a terminal in raw mode until Enter, editing with Backspace; Ctrl-C cancels. */
function typedSecret(input: SecretInput): Promise<string> {
  return new Promise((resolve, reject) => {
    let typed = ""
    let settled = false
    const cleanup = (): void => {
      input.off("data", onData)
      input.off("end", onEnd)
      input.off("close", onEnd)
      input.off("error", onError)
      input.setRawMode?.(false)
      input.pause()
    }
    const fail = (error: unknown): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      reject(error)
    }
    const onEnd = (): void => fail(new Error(refusalOf("cancelled; nothing was stored")))
    const onError = (error: unknown): void => fail(error)
    const onData = (chunk: string | Buffer): void => {
      if (settled) {
        return
      }
      const { state, typed: next } = typedSoFar(typed, String(chunk))
      typed = next
      if (state === "typing") {
        return
      }
      settled = true
      cleanup()
      if (state === "cancelled") {
        reject(new Error(refusalOf("cancelled; nothing was stored")))
        return
      }
      if (state === "too long") {
        reject(new Error(refusalOf("what was typed is too long to be a token")))
        return
      }
      resolve(typed)
    }
    input.setEncoding("utf8")
    input.setRawMode?.(true)
    input.on("data", onData)
    input.on("end", onEnd)
    input.on("close", onEnd)
    input.on("error", onError)
    input.resume()
  })
}

/**
 * The secret a person gives, after `prompt` on `output` when it is typed. A terminal is read without
 * echo; anything else is read as a pipe's first line.
 * @throws {Error} A refusal when the person cancels or types, or a pipe holds, more than a token can.
 */
async function readSecret(
  prompt: string,
  input: SecretInput,
  output: Pick<Writable, "write">,
): Promise<string> {
  if (input.isTTY !== true) {
    return await pipedSecret(input)
  }
  output.write(prompt)
  try {
    return await typedSecret(input)
  } finally {
    output.write("\n")
  }
}

export type { SecretInput }
export { readSecret }
