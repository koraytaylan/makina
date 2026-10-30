/**
 * Part of the Claude role-process stub: see claudeStub.ts.
 */

/** Scenario switches read from the environment. STUB_MODE: normal, silent-init, no-init, garbage, oversize, oversize-line (a complete record past the line bound), exit-on-turn, flood-exit (fills the event bound, then exits under its first turn), unsolicited-result, result-session, hang-turn, ignore-close, ignore-term (ignores SIGTERM and stdin close), interrupt-error (refuses an interrupt at once), silent-interrupt (never answers an interrupt), late-interrupt-ack (stops the turn, acknowledging after LATE_INTERRUPT_ACK_MS), late-interrupt-refusal (keeps the turn running, refusing the interrupt after LATE_INTERRUPT_ACK_MS), refused-interrupt-api-error (refuses an interrupt, then fails the turn with a provider error), compact, double-result, event-flood, turn-flood (the first turn fills the event bound, later turns settle with no assistant record), exit-on-resume (a resumed start exits 1 with a split stderr message before initialize). */
export const STUB_MODE = "STUB_MODE"

/** How long the late-interrupt-ack scenario delays its interrupt acknowledgement, in milliseconds. */
export const LATE_INTERRUPT_ACK_MS = 400

export const STUB_RECORD = "STUB_RECORD"

export const STUB_INIT = "STUB_INIT"

export const STUB_INITIALIZE = "STUB_INITIALIZE"

export const STUB_TOOLS = "STUB_TOOLS"

export const STUB_MCP_STATUS = "STUB_MCP_STATUS"

export const STUB_TEXT = "STUB_TEXT"

/** Modes whose turn waits for an interrupt or for the host to give up, instead of answering on its own. */
export const HOLDING_TURN_MODES: ReadonlySet<string> = new Set([
  "hang-turn",
  "interrupt-error",
  "late-interrupt-refusal",
  "refused-interrupt-api-error",
])
