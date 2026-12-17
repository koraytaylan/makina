/**
 * Tells a provider's answer from a lost connection on a role agent's failed turn. The host's events say only that an
 * API error ended the turn, and its transcript rows carry the status in prose, which is never parsed, so this reads
 * the last API failure record of the agent's transcript. Those records are the host's own and no contract promises
 * their keys, so anything this cannot prove stays an ordinary turn failure.
 */

import { API_ERROR_STATUS_KEY, IS_API_ERROR_MESSAGE_KEY } from "@makina/core/externalKeys.ts"
import { readStateFileTail } from "@makina/core/fsBoundedRead.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import { type ProviderDiagnostic, providerDiagnostic } from "./roleFailure.ts"

/** Bytes of a transcript read from its end: the record that ended a turn is the last of it. */
const TRANSCRIPT_TAIL_BYTES = 1_048_576

/** The last API failure record among the lines of `text`, or undefined when it holds none. */
function lastApiFailure(text: string): Record<string, unknown> | undefined {
  for (const line of text.split("\n").toReversed()) {
    if (line.includes(IS_API_ERROR_MESSAGE_KEY)) {
      const record = parseJsonText(line)
      if (isPlainRecord(record) && record[IS_API_ERROR_MESSAGE_KEY] === true) {
        return record
      }
    }
  }
  return undefined
}

/** Keep the turn's own diagnostic text even if the transcript has no failure record. */
async function agentProviderFailure(
  transcript: string,
  message: string,
): Promise<ProviderDiagnostic> {
  const text = await readStateFileTail(transcript, TRANSCRIPT_TAIL_BYTES)
  const record = lastApiFailure(text ?? "")
  return providerDiagnostic(message, record?.error, record?.[API_ERROR_STATUS_KEY])
}

export { agentProviderFailure }
