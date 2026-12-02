/**
 * The MCP stdio loop: reads framed lines without waiting on in-flight work, serves each
 * through the protocol, and writes every response as its request settles. Admission of
 * calls is the router's concern, so a cancellation or input end is applied as soon as read.
 */

import { errorMessage } from "@makina/core/errorMessage.ts"
import type { FramedLine } from "./mcpMessages.ts"
import { createMcpProtocol, ENGINE_SERVER_INFO, type McpRouter } from "./mcpProtocol.ts"

/**
 * Serves MCP over framed input until the input ends, `signal` aborts or a write fails, writing
 * each response as soon as its request resolves. Responses still in flight when the loop stops
 * are awaited before it returns; the caller aborts the work it must not finish.
 */
function serveMcp(
  input: AsyncIterable<FramedLine>,
  output: (line: string) => void,
  signal: AbortSignal,
  router: McpRouter,
): Promise<void> {
  const protocol = createMcpProtocol({
    serverInfo: ENGINE_SERVER_INFO,
    tools: router.list(),
    callTool: (name, args, callSignal) => router.call(name, args, callSignal),
  })
  const pending = new Set<Promise<void>>()
  const lines = input[Symbol.asyncIterator]()
  let failure: { readonly error: unknown } | undefined
  const fail = (error: unknown): void => {
    failure ??= { error }
  }
  const writeReply = (reply: string): void => {
    try {
      output(reply)
    } catch (error) {
      fail(error)
    }
  }
  const start = (line: FramedLine): void => {
    const task: Promise<void> = protocol
      .handle(line)
      .then((reply) => {
        if (reply !== undefined) {
          writeReply(reply)
        }
      }, fail)
      .finally(() => pending.delete(task))
    pending.add(task)
  }
  return new Promise<void>((resolve, reject) => {
    const drain = (): void => {
      Promise.all(pending).then(() => {
        if (failure === undefined) {
          resolve()
        } else {
          reject(new Error(`MCP stdio loop failed: ${errorMessage(failure.error)}`))
        }
      }, reject)
    }
    // Callback-driven rather than a loop, so no promise chain grows with the number of lines.
    const readNext = (): void => {
      lines
        .next()
        .then((step) => {
          if (step.done === true) {
            drain()
          } else if (signal.aborted || failure !== undefined) {
            drain()
            return lines.return?.()
          } else {
            start(step.value)
            readNext()
          }
        })
        .catch(reject)
    }
    readNext()
  })
}

export { serveMcp }
