/**
 * The client's end of an engine server's streams: a relay's MCP stream and the attach stream of the
 * mod. Each presents the server's bearer credential as it connects.
 */

import { asRefusal } from "@makina/core/errorMessage.ts"
import { AUTHORIZATION_HEADER, BEARER_SCHEME } from "./bridgeProtocol.ts"

/** Longest a stream may take to open; a live server answers within a few milliseconds. */
const STREAM_OPEN_TIMEOUT_MS = 5000

/** Bun's WebSocket takes request headers, which the DOM's declaration of the same constructor leaves out. */
const HeaderedWebSocket = WebSocket as unknown as new (
  url: string,
  options: Bun.WebSocketOptions,
) => WebSocket

/** Which stream to open, with what credential, and who takes its messages. */
interface EngineStreamTarget {
  readonly socket: string
  readonly path: string
  readonly token: string
  /**
   * Takes each text message. It listens from before the stream opens, so a message the server sends
   * the moment it accepts the stream is never missed.
   */
  readonly onMessage: (text: string) => void
  /** Called if the socket closes after opening, including any close before post-open await resumes. */
  readonly onClose?: (code: number) => void
}

/**
 * Opens one stream on the server's socket and resolves once the server accepted it.
 * @throws {Error} A refusal, when the server refuses the stream, is gone, or does not answer within
 * `timeoutMs`; the stream is closed then.
 */
function openEngineStream(
  target: EngineStreamTarget,
  timeoutMs: number = STREAM_OPEN_TIMEOUT_MS,
): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const stream = new HeaderedWebSocket(`ws+unix://${target.socket}:${target.path}`, {
      headers: { [AUTHORIZATION_HEADER]: `${BEARER_SCHEME} ${target.token}` },
    })
    stream.addEventListener("message", (event) => target.onMessage(String(event.data)))
    const opening = new AbortController()
    let opened = false
    const refuse = (cause: string): void => {
      clearTimeout(timer)
      opening.abort()
      stream.close()
      reject(new Error(asRefusal(`the engine server at ${target.socket} ${cause}`)))
    }
    const timer = setTimeout(() => refuse("did not answer in time"), timeoutMs)
    const listening = { once: true, signal: opening.signal }
    stream.addEventListener("error", () => refuse("did not accept the connection"), listening)
    stream.addEventListener("close", (event) => {
      if (opened) {
        target.onClose?.(event.code)
      } else {
        refuse("closed the connection")
      }
    })
    stream.addEventListener(
      "open",
      () => {
        opened = true
        clearTimeout(timer)
        opening.abort()
        resolve(stream)
      },
      listening,
    )
  })
}

export type { EngineStreamTarget }
export { openEngineStream }
