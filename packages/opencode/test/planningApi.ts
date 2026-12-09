/** The offline planning fake's session API: sessions, prompts and interrupts, dispatching each prompt to its fake model. */
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PARENT_ID_KEY, PROVIDER_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { PromptInput, SessionApi } from "@makina/core/sessions.ts"
import { type FakeSession, PlanningApiState } from "./planningApiState.ts"
import { authorPlan, packetContent } from "./planningAuthorModel.ts"
import { correctReviewReply, reviewReply } from "./planningReviewModel.ts"

const packetPathPattern = /ONLY docs\/plans\/(?<plan>[^/]+)\/tasks\/(?<packet>[^\s.]+\.md)/u

const settled = (): Promise<void> => Promise.resolve()

/** The plan directory and packet file a packet author is told to write, from its prompt. */
function packetPathOf(text: string): { plan: string; packet: string } {
  const { plan, packet } = packetPathPattern.exec(text)?.groups ?? {}
  if (!(plan && packet)) {
    throw new Error("missing packet path")
  }
  return { plan, packet }
}

export const BLOCKED_PACKET_REPLY = "BLOCKED: the addition contract contradicts INV-1"

/** Offline models drive real nested tools, file writes, scoped commits and Git landing. */
export class PlanningApi extends PlanningApiState {
  private readonly root: string

  constructor(root: string) {
    super()
    this.root = root
  }

  create(input: Record<string, unknown> = {}): Promise<{ id: string }> {
    const id = crypto.randomUUID()
    this.sessions.set(id, {
      id,
      [PARENT_ID_KEY]: String(input.parentID),
      title: String(input.title),
      directory: (input.location as { directory: string }).directory,
      model: input.model,
      permissions: input.permissions,
      messages: [],
    })
    return Promise.resolve({ id })
  }
  async get(input: { [SESSION_ID_FIELD]: string }): Promise<Record<string, unknown>> {
    await this.sessionLookedUp?.(input.sessionID)
    return {
      location: { directory: this.sessions.get(input.sessionID)?.directory ?? this.root },
      model: { [PROVIDER_ID_KEY]: "test", id: "main", variant: "medium" },
    }
  }
  move(input: { [SESSION_ID_FIELD]: string; directory: string }): Promise<void> {
    const session = this.sessions.get(input.sessionID)
    if (session) {
      session.directory = input.directory
    }
    return Promise.resolve()
  }
  environment = settled
  remove = settled
  async interrupt(input: { [SESSION_ID_FIELD]: string }): Promise<void> {
    this.interrupted.push(input.sessionID)
    const session = this.sessions.get(input.sessionID)
    // A reviewer that edits its scope only while being interrupted, after its reply settled.
    if (
      session?.title.startsWith("Architect review: 0001-math-core") &&
      this.controls.delete("mutateReviewOnInterrupt")
    ) {
      await writeFile(
        join(session.directory, "docs", "plans", "0001-math-core", "STATUS.md"),
        "mutated while interrupted",
      )
    }
  }
  wait = settled
  context(input: { [SESSION_ID_FIELD]: string }): Promise<readonly unknown[]> {
    return Promise.resolve(this.sessions.get(input.sessionID)?.messages ?? [])
  }
  synthetic(input: Parameters<NonNullable<SessionApi["synthetic"]>>[0]): Promise<unknown> {
    this.milestones.push(input)
    return Promise.resolve()
  }
  async prompt(input: PromptInput): Promise<{ id?: string }> {
    const session = this.sessions.get(input.sessionID)
    this.prompts.push(input.text)
    if (input.files?.length) {
      this.files.push(input.files)
      this.fileTitles.push(session?.title ?? "")
    }
    if (!session) {
      return { id: input.id }
    }
    session.messages.push({ type: "user", id: input.id, text: input.text })
    const reply = await this.respond(session, input.text)
    session.messages.push({
      type: "assistant",
      id: crypto.randomUUID(),
      content: [{ type: "text", text: reply }],
    })
    return { id: input.id }
  }
  private async respond(session: FakeSession, text: string): Promise<string> {
    if (text.startsWith("Format correction only, not another audit:")) {
      return await correctReviewReply(this, session)
    }
    if (session.title.startsWith("Architect: planning discovery")) {
      this.discoveryDirectory = session.directory
      this.discoveryStarted?.()
      await this.holdDiscovery?.()
      if (this.controls.has("mutateDiscovery")) {
        await writeFile(join(session.directory, "stray.txt"), "discovery must stay read-only")
      }
      return (
        this.discoveryReplies.shift() ??
        "Two plans: math-core owns addition; math-ui consumes it; no material user decision needed."
      )
    }
    if (session.title.startsWith("Reviewer packet author:")) {
      const { plan, packet } = packetPathOf(text)
      await this.packetStarted?.(session.id)
      if (this.controls.has("failedDelegation")) {
        throw new Error("packet author unavailable")
      }
      if (this.controls.has("omitPacket")) {
        return "COMPLETE"
      }
      if (this.controls.has("blockedPacket")) {
        return BLOCKED_PACKET_REPLY
      }
      await writeFile(
        join(session.directory, "docs", "plans", plan, "tasks", packet),
        packetContent(this),
      )
      return "COMPLETE"
    }
    if (session.title.startsWith("Architect review:")) {
      return reviewReply(this, session)
    }
    return await authorPlan(this, session, text)
  }
}
