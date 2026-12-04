/** Records the faults nothing caught in the engine server, whose own output is discarded. */
import process from "node:process"
import { PRODUCT_NAME } from "@makina/core/commandText.ts"
import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { journalFailure } from "@makina/core/journal.ts"

/** The process whose faults are recorded, as far as recording them touches it. */
interface FaultingProcess {
  readonly pid: number
  exitCode?: number | string | null | undefined
  on: (event: string, listener: (error: unknown) => void) => unknown
}

/**
 * Records every fault of `server` in full, in the journal and the diagnostics log. What an uncaught exception does to
 * the process is left to the runtime; an unhandled rejection, which a listener keeps the runtime from failing the exit
 * status for, still fails it.
 */
function recordFaults(server: FaultingProcess = process): void {
  const note = (kind: string, error: unknown): void => {
    journalFailure(`engine server ${kind}`, error)
    appendDiagnostic(
      `the ${PRODUCT_NAME} engine server ${server.pid} met an ${kind}: ${errorMessage(error)}`,
    )
  }
  server.on("uncaughtExceptionMonitor", (error) => note("uncaught exception", error))
  server.on("unhandledRejection", (error) => {
    server.exitCode = 1
    note("unhandled rejection", error)
  })
}

export type { FaultingProcess }
export { recordFaults }
