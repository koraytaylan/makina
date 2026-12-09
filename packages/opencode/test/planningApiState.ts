/** Observable records, test controls and hooks of the offline planning fake, shared by its session API and its fake models. */
import { PARENT_ID_KEY } from "@makina/core/externalKeys.ts"
import type { Planning } from "@makina/core/planning.ts"
import type { SessionApi } from "@makina/core/sessions.ts"

export const EMPTY_PLANNING_REVIEW = JSON.stringify({ findings: [] })

export const signal = (): AbortSignal => new AbortController().signal

export class PlanningApiState {
  readonly sessions = new Map<string, FakeSession>()
  readonly prompts: string[] = []
  readonly files: unknown[] = []
  /** Titles of the sessions whose prompts carried request attachments, in order. */
  readonly fileTitles: string[] = []
  readonly interrupted: string[] = []
  readonly milestones: Parameters<NonNullable<SessionApi["synthetic"]>>[0][] = []
  planner!: Pick<Planning, "execute">
  readonly controls = new Set<string>()
  discoveryStarted?: () => void
  discoveryDirectory?: string
  earlyRequests?: (sessionId: string) => Promise<void>
  /** Runs when a packet author session is prompted, before it writes or replies. */
  packetStarted?: (sessionId: string) => Promise<void>
  /** Runs when a session is read, before it is answered: a role's spawn reads its parent just before the host creates the role's session. */
  sessionLookedUp?: (sessionId: string) => Promise<void>
  /** How each packet request a fake architect made settled, in the order they settled. */
  readonly packetOutcomes: PromiseSettledResult<unknown>[] = []
  duplicatePacketResults: PromiseSettledResult<unknown>[] = []
  holdDiscovery?: () => Promise<void>
  /** Replies the next discovery turns give, in order, before the default prose decomposition. */
  readonly discoveryReplies: string[] = []
  correctionStarted?: () => void
  holdCorrection?: () => Promise<void>
  invalidRequests?: (sessionId: string) => Promise<void>
  readonly reviewPayloads = new Map<string, string>()
  /** Outcomes of the retire requests a correction pass issues under `retirePacket`. */
  retireOutcomes?: {
    concurrent: PromiseSettledResult<unknown>[]
    rejected: PromiseSettledResult<unknown>[]
    retired: unknown
  }
  /** Tracked execution entries observed right after re-checkpointing an emptied execution/. */
  emptiedExecutionTracked?: string
  emptiedExecutionClean?: boolean
}

export interface FakeSession {
  id: string
  [PARENT_ID_KEY]: string
  title: string
  directory: string
  messages: unknown[]
  model: unknown
  permissions: unknown
}
