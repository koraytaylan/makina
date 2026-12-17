import { PROVIDER_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { OPENCODE_MODEL_GRAMMAR } from "../src/modelGrammar.ts"
import type { FakeSession, Script, SessionMoveInput } from "./factoryE2eFakeSession.ts"

/**
 * The scripted session seam: state, session bookkeeping and the host-facing request methods
 * that every fake session test shares. `FakeApi` adds the prompt dispatch on top.
 */
export class FakeApiCore {
  readonly modelGrammar = OPENCODE_MODEL_GRAMMAR
  /** Every packet submitted, in order, across every session. */
  readonly prompts: string[] = []
  /** Session creations: title, model, directory, permissions. */
  readonly created: Record<string, unknown>[] = []
  readonly environments: { [SESSION_ID_FIELD]: string; stepLimit?: number }[] = []
  /** Session IDs the factory removed. */
  readonly removed: string[] = []
  readonly interrupted: string[] = []
  readonly activity: Record<string, unknown>[] = []
  readonly titles: Array<{ [SESSION_ID_FIELD]: string; title: string }> = []
  readonly moves: SessionMoveInput[] = []
  roleParent?: () => string
  parentModel: unknown = { [PROVIDER_ID_KEY]: "test", id: "parent-model", variant: "high" }
  protected readonly counts = new Map<string, number>()
  /** Overlap detector: no conversation may answer two prompts at once. */
  maxInFlight = 0
  /** Role subagents run their own conversations — they may overlap. */
  maxConcurrentSessions = 0

  protected readonly sessions = new Map<string, FakeSession>()

  protected readonly script: Script

  constructor(script: Script) {
    this.script = script
    this.session("fake-parent", "invoking session", "")
  }

  /** Give spawns a held parent whose lookup is distinct from reading the invoking chat's model. */
  holdRoleParent(): string {
    const parent = this.session("fake-role-parent", "run session", "")
    this.roleParent = () => parent.id
    return parent.id
  }

  protected session(id: string, title: string, directory: string): FakeSession {
    const record: FakeSession = {
      id,
      title,
      directory,
      turns: [],
      prompts: [],
      counts: new Map(),
      lastKind: "develop",
      lastTask: "",
      inFlight: 0,
    }
    this.sessions.set(id, record)
    return record
  }

  /** The packets one session received — e.g. what the invoking chat saw. */
  promptsOf(sessionId: string): string[] {
    return this.sessions.get(sessionId)?.prompts ?? []
  }

  /** Simulate the host deleting one session (and, for a parent, its future spawns); its turn ends. */
  loseSession(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  create(input?: Record<string, unknown>): Promise<{ id: string }> {
    const record = input ?? {}
    const id = `child-${this.created.length + 1}`
    this.created.push(record)
    // V2 links children at their parent's location, ignoring create.location.
    const parent = this.sessions.get(String(record.parentID))
    this.session(id, String(record.title ?? ""), parent?.directory ?? "")
    return Promise.resolve({ id })
  }

  remove(input: { [SESSION_ID_FIELD]: string }): Promise<void> {
    this.removed.push(input.sessionID)
    this.sessions.delete(input.sessionID)
    return Promise.resolve()
  }

  get(input: { [SESSION_ID_FIELD]: string }): Promise<Record<string, unknown>> {
    const session = this.sessions.get(input.sessionID)
    if (!session) {
      return Promise.reject(new Error(`Session.NotFoundError: ${input.sessionID} was deleted`))
    }
    return Promise.resolve({
      id: input.sessionID,
      model: this.parentModel,
      location: { directory: session.directory },
    })
  }

  move(input: SessionMoveInput): Promise<unknown> {
    const session = this.sessions.get(input.sessionID)
    if (!session) {
      return Promise.reject(new Error("unknown child"))
    }
    session.directory = input.directory
    this.moves.push(input)
    return Promise.resolve(undefined)
  }

  environment(input: { [SESSION_ID_FIELD]: string; stepLimit?: number }): Promise<void> {
    this.environments.push(input)
    return Promise.resolve()
  }

  update(input: { [SESSION_ID_FIELD]: string; title: string }): Promise<unknown> {
    this.titles.push(input)
    return Promise.resolve(undefined)
  }

  synthetic(input: Record<string, unknown>): Promise<unknown> {
    this.activity.push(input)
    return Promise.resolve({})
  }

  interrupt(input: { [SESSION_ID_FIELD]: string }): Promise<unknown> {
    this.interrupted.push(input.sessionID)
    return Promise.resolve(undefined)
  }
}
