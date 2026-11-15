/**
 * A loopback stand-in for the model API: a real Claude Code talks to it through `ANTHROPIC_BASE_URL`,
 * and each role's replies come from a script instead of a model. It keeps every tool result it receives
 * and never reads a request's headers, so the session's credential is neither stored nor printed.
 */

import {
  fromWire,
  JSON_HEADERS,
  plainMessage,
  SSE_HEADERS,
  streamBody,
  TOOL_ID_PREFIX,
  type ToolStep,
} from "./scriptedStream.ts"

/** A role's whole script: its tool calls in order, then its final text. */
interface RoleScript {
  readonly role: string
  readonly steps: readonly ToolStep[]
  readonly reply: string
}

/** The `tool_result` a role's tool call came back with, as Claude Code sent it. */
interface ReceivedResult {
  readonly role: string
  readonly label: string
  readonly input: Record<string, unknown>
  readonly isError: boolean
  readonly text: string
}

/** Turns a request's first user text into the script of the role it opens, or undefined for any other request. */
type ScriptChooser = (firstUserText: string) => RoleScript | undefined

/** Answered before a step is sent; a scenario holds a role here for as long as it likes. */
type StepGate = (role: string, step: number) => Promise<void>

/** One running fake. */
interface ScriptedModel {
  readonly url: string
  readonly results: ReceivedResult[]
  /** Requests no script claimed, by their first text; a role among them is a fixture error. */
  readonly unclaimed: string[]
  /** The number of requests each role made. */
  readonly requests: Map<string, number>
  /** The number of conversations each role opened: more than one is a role started again. */
  readonly starts: Map<string, number>
  /** The text that closed each request, by role: what a live role was told after its first packet. */
  readonly lastTexts: { role: string; text: string }[]
  setGate: (gate: StepGate | undefined) => void
  stop: () => void
}

interface MessageBlock {
  readonly type?: string
  readonly text?: string
  readonly toolUseId?: string
  readonly isError?: boolean
  readonly content?: unknown
}

interface RequestMessage {
  readonly role?: string
  readonly content?: string | readonly MessageBlock[]
}

interface MessagesRequest {
  readonly model?: string
  readonly stream?: boolean
  readonly messages?: readonly RequestMessage[]
}

/** What one fake keeps between requests. */
interface ModelState {
  readonly choose: ScriptChooser
  readonly results: ReceivedResult[]
  readonly unclaimed: string[]
  readonly requests: Map<string, number>
  readonly starts: Map<string, number>
  readonly lastTexts: { role: string; text: string }[]
  readonly filed: Set<string>
  gate?: StepGate
}

const UNCLAIMED_EXCERPT = 160
const TOOL_ID_STEP = new RegExp(`^${TOOL_ID_PREFIX}(\\d+)$`, "u")
/** The reply of any request outside a role: titles and the host's own small calls. */
const PLAIN_REPLY = "ok"

/** A message's whole text, tool results left out. */
function messageText(message: RequestMessage | undefined): string {
  const content = message?.content
  if (typeof content === "string") {
    return content
  }
  return (content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n")
}

/** A tool result's text, whichever shape it was sent in. */
function resultText(content: unknown): string {
  if (typeof content === "string") {
    return content
  }
  if (Array.isArray(content)) {
    return content.map((block) => (block as MessageBlock).text ?? "").join("\n")
  }
  return ""
}

/** The blocks of every message, which tool results are among. */
function messageBlocks(messages: readonly RequestMessage[]): MessageBlock[] {
  return messages.flatMap((message) => {
    if (typeof message.content === "string") {
      return []
    }
    return message.content ?? []
  })
}

/** Files each tool result of a role's request once, under the step that asked for it. */
function fileResults(
  state: ModelState,
  script: RoleScript,
  messages: readonly RequestMessage[],
): void {
  for (const block of messageBlocks(messages).filter(({ type }) => type === "tool_result")) {
    const stepIndex = TOOL_ID_STEP.exec(block.toolUseId ?? "")?.[1] ?? ""
    const key = `${script.role}/${stepIndex}`
    const step = script.steps[Number(stepIndex)]
    if (step !== undefined && stepIndex !== "" && !state.filed.has(key)) {
      state.filed.add(key)
      state.results.push({
        role: script.role,
        label: step.label ?? step.tool,
        input: step.input,
        isError: block.isError === true,
        text: resultText(block.content),
      })
    }
  }
}

/** The answer to a request no script claimed. */
function plainAnswer(body: MessagesRequest): Response {
  if (body.stream === true) {
    return new Response(streamBody("plain", body.model, PLAIN_REPLY), { headers: SSE_HEADERS })
  }
  return new Response(plainMessage(body.model, PLAIN_REPLY), { headers: JSON_HEADERS })
}

/** The next step of the role a request belongs to, or a plain answer for any other request. */
async function answer(state: ModelState, request: Request): Promise<Response> {
  const body = fromWire(await request.json()) as MessagesRequest
  const messages = body.messages ?? []
  const firstText = messageText(messages[0])
  // A host may open a conversation with a preamble of its own before the packet.
  const opening = messages
    .filter((message) => message.role === "user")
    .map(messageText)
    .join("\n")
  const script = state.choose(firstText) ?? state.choose(opening)
  if (script === undefined) {
    state.unclaimed.push(firstText.slice(0, UNCLAIMED_EXCERPT))
    return plainAnswer(body)
  }
  state.requests.set(script.role, (state.requests.get(script.role) ?? 0) + 1)
  fileResults(state, script, messages)
  state.lastTexts.push({ role: script.role, text: messageText(messages.at(-1)) })
  const step = messages.filter((message) => message.role === "assistant").length
  if (step === 0) {
    state.starts.set(script.role, (state.starts.get(script.role) ?? 0) + 1)
  }
  await state.gate?.(script.role, step)
  const next = script.steps[step] ?? script.reply
  return new Response(streamBody(String(step), body.model, next), { headers: SSE_HEADERS })
}

/** Starts the fake on a free loopback port. */
function startScriptedModel(choose: ScriptChooser): ScriptedModel {
  const state: ModelState = {
    choose,
    results: [],
    unclaimed: [],
    requests: new Map(),
    starts: new Map(),
    lastTexts: [],
    filed: new Set(),
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname.endsWith("/count_tokens")) {
        return new Response('{"input_tokens":100}', { headers: JSON_HEADERS })
      }
      if (request.method === "POST" && pathname.endsWith("/v1/messages")) {
        return answer(state, request)
      }
      return new Response("{}", { headers: JSON_HEADERS })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    results: state.results,
    unclaimed: state.unclaimed,
    requests: state.requests,
    starts: state.starts,
    lastTexts: state.lastTexts,
    setGate: (gate) => {
      state.gate = gate
    },
    stop: () => {
      server.stop(true)
    },
  }
}

export type { ToolStep } from "./scriptedStream.ts"
export type { ReceivedResult, RoleScript, ScriptChooser, ScriptedModel, StepGate }
export { startScriptedModel }
