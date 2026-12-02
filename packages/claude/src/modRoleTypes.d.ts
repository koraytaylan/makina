/**
 * Hand-declared subset of the Claude Code function-hook API that role agents use: the agent services, and the events
 * and answers the role executor and the guard plugin read. It sits beside modTypes.d.ts on the same terms: only the
 * members called are declared, and each matches the shipped declarations.
 */

import type {
  AGENT_ID_KEY,
  AGENT_TYPE_KEY,
  CACHE_CREATION_INPUT_TOKENS_KEY,
  CACHE_READ_INPUT_TOKENS_KEY,
  INPUT_TOKENS_KEY,
  OUTPUT_TOKENS_KEY,
  TASK_ID_KEY,
  TRANSCRIPT_PATH_KEY,
} from "../../core/src/externalKeys.ts"
import type { RoleAgentSpec } from "./roleWire.ts"

/** tool.check input: the tool as the model names it. */
interface ModToolCheck {
  readonly tool: string
}

/** agent.offer input: the agent type offered to the model. */
interface ModAgentOffer {
  readonly agent: string
}

/** agent.spawn input: what the guard reads of a spawn, and the directory it rewrites. */
interface ModSpawnInput {
  readonly subagentType: string
  readonly description: string
  readonly cwd?: string
  /** Present when the run resumes an agent; a hook can only refuse it. */
  readonly resume?: { readonly agentId: string }
}

/** The token counts of a turn and the model that answered it. */
interface ModTurnUsage {
  readonly [INPUT_TOKENS_KEY]: number
  readonly [OUTPUT_TOKENS_KEY]: number
  readonly [CACHE_READ_INPUT_TOKENS_KEY]: number
  readonly [CACHE_CREATION_INPUT_TOKENS_KEY]: number
  readonly model: string
}

/** turn.complete input: how a turn ended, in the loop `agentId` names, absent on the main loop. */
interface ModTurnComplete {
  readonly turnId: string
  readonly reason: "answer" | "aborted" | "refusal" | "error"
  readonly agentId?: string
  readonly usage?: ModTurnUsage
}

/** prompt.submit input: the prompt's text and where the host says it came from. */
interface ModPromptSubmit {
  readonly text: string
  readonly origin: { readonly kind: string }
}

/** session.compact input: what is compacting, in the loop `agentId` names, absent on the main conversation. */
interface ModCompactInput {
  readonly trigger: string
  readonly agentId?: string
}

/** session.compact result: the counts of a compaction, or why it was skipped. */
type ModCompactResult =
  | {
      readonly skip?: undefined
      readonly tokensBefore?: number
      readonly tokensAfter?: number
      readonly usage?: unknown
    }
  | { readonly skip: string }

/** classic.SubagentStart input: which agent started, and the session's transcript. */
interface ModSubagentStart {
  readonly [AGENT_ID_KEY]: string
  readonly [AGENT_TYPE_KEY]: string
  readonly [TRANSCRIPT_PATH_KEY]: string
}

/** One agent of this session, as `$.agent.list()` gives it. */
interface ModAgentInfo {
  readonly id: string
  readonly type: string
  readonly status: string
  readonly name?: string
}

/** What `$.agent.spawn` answers: the started agent, or the reason it was refused. */
type ModSpawnResult =
  | { readonly agentId?: string; readonly model: string; readonly deny?: undefined }
  | { readonly deny: string }

/** Subagent services: `register` defines a type, `spawn` starts an agent of one, `list` names the session's agents. */
interface ModAgent {
  readonly register: (spec: RoleAgentSpec) => Promise<{ readonly agent: string }>
  readonly spawn: (input: {
    readonly prompt: string
    readonly description: string
    readonly subagentType: string
  }) => Promise<ModSpawnResult>
  readonly list: () => Promise<readonly ModAgentInfo[]>
}

/** Tool services: `call` runs a built-in tool as the plugin. */
interface ModTool {
  readonly call: (input: {
    readonly tool: "TaskStop"
    readonly [TASK_ID_KEY]: string
  }) => Promise<unknown>
}

/** One tool call of a transcript message, as `$.session.messages` gives it. */
interface ModToolUse {
  readonly tool: string
  readonly input: Readonly<Record<string, unknown>>
  readonly isError?: true
}

/** One transcript message, as `$.session.messages` gives it. */
interface ModMessage {
  readonly role: "user" | "assistant"
  readonly text: string
  readonly toolUses: readonly ModToolUse[]
}

export type {
  ModAgent,
  ModAgentOffer,
  ModCompactInput,
  ModCompactResult,
  ModMessage,
  ModPromptSubmit,
  ModSpawnInput,
  ModSubagentStart,
  ModTool,
  ModToolCheck,
  ModTurnComplete,
}
