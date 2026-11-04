import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { ToolContext, Info as ToolInfo } from "@opencode/plugin/promise/tool"
import { PROVIDER_ID_KEY, SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { ANCHOR_TITLE_SUFFIX } from "../src/opencode/locationAnchor.ts"
import type { MakinaTool } from "../src/plugin.ts"
import type { TaskProgress } from "../src/taskOrchestrator.ts"
import { runTaskModel } from "./taskModel.ts"

export class CommandSessions {
  /** The fixture root of the test that created this session. */
  private readonly currentRoot: () => string

  constructor(currentRoot: () => string) {
    this.currentRoot = currentRoot
  }
  readonly children: Record<string, unknown>[] = []
  readonly notices: Record<string, unknown>[] = []
  readonly parentPrompts: string[] = []
  readonly interrupted: string[] = []
  readonly parentInputs: Record<string, unknown>[] = []
  readonly parentReplies: string[] = []
  /** Every role-session prompt input, including forwarded request attachments. */
  readonly childInputs: Record<string, unknown>[] = []
  readonly reports: string[] = []
  /** Location anchor sessions, kept apart from role children. */
  readonly anchors: Record<string, unknown>[] = []
  /** Live status sessions the run opened for its host sweeps. */
  readonly statusSessions: Record<string, unknown>[] = []
  readonly anchorPrompts: string[] = []
  readonly anchorInterrupts: string[] = []
  readonly removedAnchors: string[] = []
  /** How many anchors were already removed when each framed final report arrived. */
  readonly removedAnchorsAtReports: number[] = []
  /** When set, every anchor creation fails, as on a host refusing new sessions. */
  failAnchorCreation = false
  /** Runs when a repair orchestrator is spawned, such as an automatic repair of a failed run. */
  onRepair?: () => void | Promise<void>
  /** Replies for repair architect and review architect turns; unset, they get the default reply. */
  repairWorker?: (role: "architect" | "reviewer") => Promise<string>
  private readonly queuedNotices: string[] = []
  private readonly reportWaiters: Array<(text: string) => void> = []
  private readonly noticeWaiters: Array<() => void> = []
  failAdmission = false
  /** When set, the parent's session lookup hangs until cancelled and calls this once it is issued. */
  hangParentLookup?: () => void
  /** When set, the parent's session lookup fails, as a host outage would. */
  failParentLookup = false
  /** When set, the parent's session lookup reports the session deleted (a classified absence). */
  parentDeleted = false
  onDevelop?: () => void | Promise<void>
  /** When set, the parent's informational activity milestones fail, as during a host unload. */
  failActivity = false
  /** Runs once, when a preflight milestone is delivered: the admission is then in flight. */
  onPreflight?: () => void | Promise<void>
  taskTool?: ToolInfo | MakinaTool
  private readonly turns = new Map<string, unknown[]>([["parent", []]])
  private readonly directories = new Map<string, string>()
  private readonly actorTurns = new Map<string, Promise<void>>()
  private readonly actorSignals = new Map<string, AbortController>()

  /** Place a session in another folder, such as one outside Git. */
  locate(sessionId: string, directory: string): void {
    this.directories.set(sessionId, directory)
  }

  private admissionUnavailable(): boolean {
    return this.failAdmission
  }

  private anchorCreationUnavailable(): boolean {
    return this.failAnchorCreation
  }

  async create(input?: Record<string, unknown>): Promise<{ id: string }> {
    // A host sweep's live status session: held like an anchor, never a role.
    if (String(input?.title).startsWith(`Makina ${RESULT_SLUG} · `)) {
      this.statusSessions.push(input ?? {})
      return { id: `status-${this.statusSessions.length}` }
    }
    if (String(input?.title).endsWith(ANCHOR_TITLE_SUFFIX)) {
      this.anchors.push(input ?? {})
      if (this.anchorCreationUnavailable()) {
        throw new Error("anchor creation unavailable")
      }
      return { id: `anchor-${this.anchors.length}` }
    }
    this.children.push(input ?? {})
    if (String(input?.title).startsWith(REPAIR_ORCHESTRATOR_TITLE)) {
      await this.onRepair?.()
    }
    const id = `child-${this.children.length}`
    this.turns.set(id, [])
    this.directories.set(id, this.currentRoot())
    return { id }
  }

  get(
    input: { [SESSION_ID_FIELD]: string },
    options?: { signal?: AbortSignal },
  ): Promise<Record<string, unknown>> {
    if (input.sessionID === "parent" && this.failParentLookup) {
      return Promise.reject(new Error("host session lookup unavailable"))
    }
    if (input.sessionID === "parent" && this.parentDeleted) {
      return Promise.reject(new Error("Session.NotFoundError: parent"))
    }
    let hang: (() => void) | undefined
    if (input.sessionID === "parent") {
      hang = this.hangParentLookup
    } else {
      hang = undefined
    }
    if (hang) {
      const signal = options?.signal
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
        hang()
      })
    }
    return Promise.resolve({
      location: { directory: this.directories.get(input.sessionID) ?? this.currentRoot() },
      model: { [PROVIDER_ID_KEY]: "test", id: "chosen" },
    })
  }

  move(input: { [SESSION_ID_FIELD]: string; directory: string }): Promise<unknown> {
    this.directories.set(input.sessionID, input.directory)
    return Promise.resolve(undefined)
  }

  environment(): Promise<void> {
    return Promise.resolve()
  }

  remove({ sessionID }: { [SESSION_ID_FIELD]: string }): Promise<void> {
    if (!sessionID.startsWith("anchor-")) {
      return Promise.reject(new Error("completed evidence must be retained"))
    }
    this.removedAnchors.push(sessionID)
    return Promise.resolve()
  }

  /** Admit an anchor's or a status session's held turn; whether `sessionId` is one. */
  private heldPrompt(sessionId: string, text: string): boolean {
    if (sessionId.startsWith("anchor-")) {
      this.anchorPrompts.push(text)
    }
    return sessionId.startsWith("anchor-") || sessionId.startsWith("status-")
  }

  async prompt(input: Record<string, unknown>): Promise<unknown> {
    const sessionId = String(input.sessionID)
    const text = String(input.text)
    if (this.heldPrompt(sessionId, text)) {
      return {}
    }
    if (sessionId === "parent") {
      this.parentPrompts.push(text)
      this.parentInputs.push(input)
      if (text.includes("[makina final report")) {
        this.reports.push(text)
        this.removedAnchorsAtReports.push(this.removedAnchors.length)
        for (const resolve of this.reportWaiters.splice(0)) {
          resolve(text)
        }
      }
      if (this.admissionUnavailable()) {
        throw new Error("prompt admission unavailable")
      }
      this.turns.get("parent")?.push({ type: "user", content: [{ type: "text", text }] })
      return {}
    }
    const messages = this.turns.get(sessionId)
    if (!messages) {
      throw new Error("unknown child")
    }
    this.childInputs.push(input)
    const creation = this.children.find((_entry, index) => `child-${index + 1}` === sessionId)
    if (!creation) {
      throw new Error("missing child creation")
    }
    const directory = this.directories.get(sessionId)
    if (!directory) {
      throw new Error("missing effective child location")
    }
    if (
      text.startsWith("You are the task orchestrator") ||
      String(creation.title).startsWith(REPAIR_ORCHESTRATOR_TITLE)
    ) {
      return this.admitTaskActor(sessionId, text, String(input.id), messages)
    }
    let reply = await this.repairReply(String(creation.title))
    if (text.startsWith("You are the factory developer")) {
      await this.onDevelop?.()
      await mkdir(join(directory, "src"), { recursive: true })
      await writeFile(join(directory, "src/result.ts"), "export const result = true\n")
      this.onDevelop?.()
      reply = JSON.stringify({
        status: "COMPLETE",
        summary: "Created src/result.ts; test -f src/result.ts pending host execution.",
        attempted: ["Created src/result.ts for the configured host proof"],
        reason: "",
        failed: [],
      })
    }
    const id = String(input.id)
    messages.push({ id, type: "user", content: [{ type: "text", text }] })
    messages.push({
      id: `${id}-reply`,
      type: "assistant",
      content: [{ type: "text", text: reply }],
    })
    return { id }
  }

  /** A repair role's scripted reply, or the default acceptance for any other role. */
  private repairReply(title: string): Promise<string> {
    const role = REPAIR_ROLE_TITLES.find(([prefix]) => title.startsWith(prefix))?.[1]
    if (role && this.repairWorker) {
      return this.repairWorker(role)
    }
    return Promise.resolve('{"verdict":"ACCEPT","findings":[]}')
  }

  private admitTaskActor(
    sessionId: string,
    text: string,
    id: string,
    messages: unknown[],
  ): Promise<unknown> {
    messages.push({ id, type: "user", content: [{ type: "text", text }] })
    const controller = new AbortController()
    this.actorSignals.set(sessionId, controller)
    const turn = runTaskModel({
      sessionId,
      prompt: text,
      signal: controller.signal,
      invoke: (owner, request, signal) => this.invokeTaskTool(owner, request, signal),
    }).then((reply) => {
      messages.push({
        id: `${id}-reply`,
        type: "assistant",
        content: [{ type: "text", text: reply }],
      })
    })
    this.actorTurns.set(sessionId, turn)
    return Promise.resolve({ id })
  }

  private async invokeTaskTool(
    sessionId: string,
    input: unknown,
    signal: AbortSignal,
  ): Promise<TaskProgress> {
    if (!this.taskTool) {
      throw new Error("task tool is not registered")
    }
    const result = await this.taskTool.execute(input, {
      [SESSION_ID_FIELD]: sessionId,
      signal,
      progress: () => Promise.resolve(),
    } as unknown as ToolContext)
    if (typeof result.content !== "string") {
      throw new Error("expected task progress")
    }
    return JSON.parse(result.content) as TaskProgress
  }

  wait({ sessionID }: { [SESSION_ID_FIELD]: string }): Promise<unknown> {
    return this.actorTurns.get(sessionID) ?? Promise.resolve(undefined)
  }
  context({ sessionID }: { [SESSION_ID_FIELD]: string }): Promise<readonly unknown[]> {
    return Promise.resolve(this.turns.get(sessionID) ?? [])
  }
  synthetic(input: Record<string, unknown>): Promise<unknown> {
    const preflight = this.onPreflight
    if (
      preflight &&
      input.sessionID === "parent" &&
      String(input.text).includes("validating the plan")
    ) {
      this.onPreflight = undefined
      Promise.resolve(preflight()).catch(() => undefined)
    }
    if (
      input.sessionID === "parent" &&
      this.failActivity &&
      String(input.text).startsWith(ACTIVITY_FRAME_PREFIX)
    ) {
      return Promise.reject(new Error("activity delivery unavailable"))
    }
    this.notices.push(input)
    for (const notify of this.noticeWaiters.splice(0)) {
      notify()
    }
    // The real host drains queue inputs as new turns even when resume=false; steer joins the current turn.
    if (input.sessionID === "parent" && input.delivery === "queue") {
      this.queuedNotices.push(String(input.description))
    }
    return Promise.resolve({})
  }

  /** Model the main tool's completion followed by the host draining any standalone queue inputs. */
  completeMainTurn(report: string): void {
    this.parentReplies.push(report)
    this.parentReplies.push(...this.queuedNotices.map((text) => `Noted: ${text}`))
    this.queuedNotices.length = 0
  }

  /** Await a framed final report containing `text`, delivered by background work when it settles. */
  waitForReportContaining(text: string): Promise<string> {
    const delivered = this.reports.find((report) => report.includes(text))
    if (delivered !== undefined) {
      return Promise.resolve(delivered)
    }
    return new Promise((resolve) => {
      const wait = (report: string): void => {
        if (report.includes(text)) {
          resolve(report)
        } else {
          this.reportWaiters.push(wait)
        }
      }
      this.reportWaiters.push(wait)
    })
  }

  /** The displayed text of the latest parent-conversation notice. */
  lastNotice(): string | undefined {
    const notices = this.notices.filter((notice) => notice.sessionID === "parent")
    const last = notices.at(-1)
    if (last === undefined) {
      return undefined
    }
    return String(last.description)
  }

  /** Await a parent-conversation command notice whose displayed text contains `text`. */
  waitForNoticeContaining(text: string): Promise<Record<string, unknown>> {
    const matching = () =>
      this.notices.find(
        (notice) => notice.sessionID === "parent" && String(notice.description).includes(text),
      )
    return new Promise((resolve) => {
      const check = (): void => {
        const found = matching()
        if (found) {
          resolve(found)
        } else {
          this.noticeWaiters.push(check)
        }
      }
      check()
    })
  }

  /** Await the framed final report delivered after a background run settles. */
  waitForReport(): Promise<string> {
    const last = this.reports.at(-1)
    if (last !== undefined) {
      return Promise.resolve(last)
    }
    return new Promise((resolve) => this.reportWaiters.push(resolve))
  }
  /** When set, every interrupt confirmation waits for it, holding role cleanup open. */
  heldInterrupts?: Promise<void>

  async interrupt({ sessionID }: { [SESSION_ID_FIELD]: string }): Promise<unknown> {
    if (sessionID.startsWith("status-")) {
      return undefined
    }
    if (sessionID.startsWith("anchor-")) {
      this.anchorInterrupts.push(sessionID)
      return undefined
    }
    this.interrupted.push(sessionID)
    this.actorSignals.get(sessionID)?.abort()
    await this.heldInterrupts
    return undefined
  }
}

/** Title of the coordinator every repair, automatic or requested, spawns. */
export const REPAIR_ORCHESTRATOR_TITLE = "Repair orchestrator: Makina repair"

/** Title prefixes of the repair roles the coordinator drives; the host appends the model. */
export const REPAIR_ROLE_TITLES = [
  ["Architect: Makina repair", "architect"],
  ["Architect review: Makina repair", "reviewer"],
] as const

export const RESULT_SLUG = "0001-result"

/** Model-facing frame that opens every informational activity milestone. */
export const ACTIVITY_FRAME_PREFIX = "[makina activity"
