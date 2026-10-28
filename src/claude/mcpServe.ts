/**
 * The MCP stdio loop: reads framed lines, serves each through the protocol with a bounded
 * number of requests in flight, and writes every response as its request settles.
 */

import { errorMessage } from "../errorMessage.ts"
import type { FramedLine } from "./mcpMessages.ts"
import { createMcpProtocol, ENGINE_SERVER_INFO, type McpRouter } from "./mcpProtocol.ts"

/** Requests served at once; reading the next line waits for a slot, so core calls and memory stay bounded. */
const MAX_IN_FLIGHT_REQUESTS = 16

/** Resolves once fewer than MAX_IN_FLIGHT_REQUESTS requests are pending, at once when there is room. */
function freeSlot(pending: ReadonlySet<Promise<void>>): Promise<unknown> {
  if (pending.size < MAX_IN_FLIGHT_REQUESTS) {
    return Promise.resolve()
  }
  return Promise.race(pending)
}

/**
 * Serves MCP over framed input until the input ends or `signal` aborts, writing each
 * response as soon as its request resolves. At most MAX_IN_FLIGHT_REQUESTS run at once:
 * the next line is read only once a slot is free. Responses still in flight when the loop
 * stops are awaited before it returns; the caller aborts the work it must not finish.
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
  const start = (line: FramedLine): void => {
    const task: Promise<void> = protocol
      .handle(line)
      .then(
        (reply) => {
          if (reply !== undefined) {
            output(reply)
          }
        },
        (error: unknown) => {
          failure ??= { error }
        },
      )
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
      const slot = freeSlot(pending)
      slot
        .then(() => lines.next())
        .then((step) => {
          if (step.done === true) {
            drain()
          } else if (signal.aborted) {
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

export { MAX_IN_FLIGHT_REQUESTS, serveMcp }
