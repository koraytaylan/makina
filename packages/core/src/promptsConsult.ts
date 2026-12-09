/** The packets of the host's one-shot architect consultation on a developer's failed attempt. */

import { hostConfigurationRule } from "./promptsRules.ts"

/** Opening of every consultation packet; the host recognizes a consultation turn by it. */
const CONSULTATION_LEAD = "You are a read-only task architect giving one bounded consultation"

/** The reply contract both packets state: one fenced block holding exactly one of two verdicts. */
function consultVerdictContract(): string {
  return `Reply with ONLY one fenced json block, no other text, holding exactly one of these two verdicts.
- VIABLE when a developer, inside the packet's touches and the approved contract, can still reach acceptance: the account's own options include one that works, or you can name the one that does. A contradiction the developer reported is not a contradiction when the approved sources allow a reading that satisfies every stated requirement. "direction" names the concrete approach in a few sentences, without code.
- BLOCKED when no such path exists: the approved contract contradicts itself or the checkout, the work lies outside the packet's touches, or it needs authority a developer lacks. "reason" states the source-backed cause.

\`\`\`json
{"verdict": "VIABLE", "direction": "..."}
\`\`\`

\`\`\`json
{"verdict": "BLOCKED", "reason": "..."}
\`\`\``
}

/**
 * The consultation of one failed developer attempt. `history` carries every report and host
 * evidence the task has accumulated, so the architect answers from the developer's own account.
 */
function consultationPacket(input: {
  taskId: string
  worktree: string
  brief: string
  history: string
}): string {
  return `${CONSULTATION_LEAD} on task ${input.taskId}. Its developer failed and holds the full context of the attempt; you answer one question, you do not investigate or take over: does a path remain that a developer can take, and which one? Do not implement, edit, approve or spawn agents. Inspect the checkout, ${input.worktree}, only as far as needed to confirm or refute a claim in the account, and answer from it.
${hostConfigurationRule(true)}

# The developer's task packet
${input.brief}

${input.history}

${consultVerdictContract()}`
}

/** Ask for the verdict again after a reply that was not one. */
function consultationFormatPacket(): string {
  return `${CONSULTATION_LEAD}; your reply was not a valid consultation verdict.

${consultVerdictContract()}`
}

export { CONSULTATION_LEAD, consultationFormatPacket, consultationPacket }
