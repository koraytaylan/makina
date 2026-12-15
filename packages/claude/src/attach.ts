#!/usr/bin/env bun
/**
 * The mod's attach process: the one way the engine server's requests reach Claude Code's surface.
 * The mod starts it with the server's socket as its argument and the server's credential on its
 * standard input, and reads its standard output, where each request the server pushes is one line.
 * It ends when the server closes the stream or the mod ends it, and its exit code says which:
 * ATTACH_SUPERSEDED_EXIT when a newer attach took its place, so the mod does not attach again.
 */

import process from "node:process"
import { errorMessage } from "@makina/core/errorMessage.ts"
import {
  ATTACH_SUPERSEDED_CODE,
  ATTACH_SUPERSEDED_EXIT,
  ATTACHED_LINE,
  ENGINE_ATTACH_PATH,
  MAX_BRIDGE_TOKEN_LENGTH,
} from "./bridgeProtocol.ts"
import { openEngineStream } from "./engineStream.ts"

/** The exit code of an attach that could not connect, or was given no socket or credential. */
const ATTACH_FAILED_EXIT = 1

/** The credential on `input`, read whole and trimmed; a longer one than a credential can be is cut, and then refused by the server. */
async function credentialFrom(input: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder()
  let text = ""
  for await (const chunk of input) {
    text = `${text}${decoder.decode(chunk, { stream: true })}`.slice(0, MAX_BRIDGE_TOKEN_LENGTH + 1)
  }
  return text.trim()
}

/**
 * Attaches to the server at `socket` and writes ATTACHED_LINE to `output`, then each pushed request
 * as one line, until the stream closes.
 * @returns The exit code: 0 when the server closed the stream, ATTACH_SUPERSEDED_EXIT when a newer
 * attach replaced this one.
 * @throws {Error} When the server does not accept the stream.
 */
async function attach(
  socket: string,
  token: string,
  output: (line: string) => void,
): Promise<number> {
  // The server pushes its backlog the moment it accepts the stream, so lines are held until the attached line is out.
  const held: string[] = []
  let write = (line: string): void => {
    held.push(line)
  }
  let earlyCloseCode: number | undefined
  let onClosed: ((code: number) => void) | undefined
  const exitCodeFor = (code: number): number => {
    if (code === ATTACH_SUPERSEDED_CODE) {
      return ATTACH_SUPERSEDED_EXIT
    }
    return 0
  }
  await openEngineStream({
    socket,
    path: ENGINE_ATTACH_PATH,
    token,
    onMessage: (text) => write(`${text}\n`),
    onClose: (code) => {
      earlyCloseCode = code
      onClosed?.(code)
    },
  })
  output(`${ATTACHED_LINE}\n`)
  for (const line of held) {
    output(line)
  }
  write = output
  if (earlyCloseCode !== undefined) {
    return exitCodeFor(earlyCloseCode)
  }
  return new Promise<number>((resolve) => {
    onClosed = (code) => resolve(exitCodeFor(code))
  })
}

/** Runs the attach of this process and exits with its code. */
async function runAttach(): Promise<void> {
  // The mod ends this process by closing its output or signalling it; either ends it at once.
  process.stdout.on("error", () => process.exit(0))
  try {
    const [, , socket] = process.argv
    if (socket === undefined || socket === "") {
      throw new Error("the engine server's socket is missing from the arguments")
    }
    const token = await credentialFrom(process.stdin)
    process.exit(await attach(socket, token, (line) => process.stdout.write(line)))
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`)
    process.exit(ATTACH_FAILED_EXIT)
  }
}

if (import.meta.main) {
  runAttach()
}

export { attach }
