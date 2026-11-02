import type { CreateClaudeHost } from "../src/claude/contract.ts"
import { createClaudeHost } from "../src/claude/host.ts"
import type { SessionApi } from "../src/sessions.ts"
import { recordingSessionApi } from "./claudeRoleLifecycleFixtures.ts"

/**
 * A recording host whose session API locates `sessionId` in `directory`. Its lookups after the first
 * `locatedLookups` (every lookup when unset) fail for a host reason, not as a deleted session. Every
 * other call is recorded by name and refused.
 */
export function locatingRecordingHost(
  calls: string[],
  sessionId: string,
  directory: string,
  locatedLookups?: number,
): CreateClaudeHost {
  return (config) => {
    const parts = createClaudeHost(config)
    let lookups = 0
    const api = new Proxy(recordingSessionApi(calls), {
      get: (target, property) => {
        if (property !== "get") {
          return Reflect.get(target, property)
        }
        return (input: Parameters<SessionApi["get"]>[0]) => {
          calls.push(`get ${input.sessionID}`)
          if (input.sessionID !== sessionId) {
            return Promise.reject(new Error(`recorded get ${input.sessionID}`))
          }
          lookups += 1
          if (locatedLookups !== undefined && lookups > locatedLookups) {
            return Promise.reject(new Error("host session lookup timed out"))
          }
          return Promise.resolve({ id: sessionId, directory })
        }
      },
    }) as SessionApi
    return {
      ...parts,
      host: { ...parts.host, sessions: { api, dispose: () => Promise.resolve() } },
    }
  }
}
