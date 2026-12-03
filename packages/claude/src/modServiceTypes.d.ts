/**
 * Hand-declared subset of the Claude Code function-hook API through which the makina mod reaches its
 * engine server: the MCP call that says where the server listens, a request over the server's Unix
 * socket, and the child process whose output is the server's request stream. Only the members the
 * mod calls are declared, each as Claude Code 2.1.335 documents it.
 */

/** What one `$.http.fetch` resolves with once the body is read. */
interface ModHttpResponse {
  readonly status: number
  readonly text: string
}

/**
 * The network through the host. The mod makes one kind of request: to its engine server, over the
 * server's Unix socket (`socketPath`), where the URL gives only the path. `timeoutMs` bounds the whole
 * call; Claude Code allows ten minutes at most.
 */
interface ModHttp {
  fetch: (
    url: string,
    init: {
      readonly method: string
      readonly headers: Readonly<Record<string, string>>
      readonly body: string
      readonly socketPath: string
      readonly timeoutMs: number
    },
  ) => Promise<ModHttpResponse>
}

/** One piece of a spawned child's output, as it came and not by line. */
interface ModProcessChunk {
  readonly stream: "stdout" | "stderr"
  readonly text: string
}

/** How a spawned child ended: its exit code, or the signal that ended it. */
interface ModProcessResult {
  readonly code: number | null
  readonly signal: string | null
}

/**
 * Child processes through the host. `spawn` starts one for as long as its stream is read: the pieces of
 * its output, then how it ended. `input` is written to its standard input, which is then closed. Leaving
 * the stream, or the module unloading, ends the child.
 */
interface ModProcess {
  spawn: (request: {
    readonly argv: readonly string[]
    readonly input?: string
  }) => AsyncGenerator<ModProcessChunk, ModProcessResult>
}

/**
 * MCP services: `call` invokes a tool on a plugin-shipped server and resolves with its MCP result;
 * `connect` resolves once a server the plugin's manifest lists has joined the session, or says why not.
 */
interface ModMcp {
  call: (server: string, tool: string, args: Record<string, unknown>) => Promise<unknown>
  connect: (
    server: string,
  ) => Promise<
    | { readonly isConnected: true; readonly server: string }
    | { readonly isConnected: false; readonly reason: string; readonly message: string }
  >
}

export type { ModHttp, ModHttpResponse, ModMcp, ModProcess, ModProcessChunk, ModProcessResult }
