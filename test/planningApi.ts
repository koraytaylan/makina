import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PARENT_ID_KEY, PROVIDER_ID_KEY, SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { statusClean } from "../src/gitStatus.ts"
import type { Planning } from "../src/planning.ts"
import type { PromptInput, SessionApi } from "../src/sessions.ts"
import { MATH_ARCHITECTURE, MATH_TASK_PACKET } from "./planFixture.ts"

export const EMPTY_PLANNING_REVIEW = JSON.stringify({ findings: [] })

export const packetPathPattern = /ONLY docs\/plans\/([^/]+)\/tasks\/([^\s.]+\.md)/u

export const planOwnerPattern = /OWNER of docs\/plans\/([^/]+)\//u

/** The PLAN.md frontmatter line declaring the integration-scoped group check. */
export const groupChecksLinePattern = /^checks: \[\{name: group,.*\n/mu

/** No permission bits: reading the file fails with EACCES for a non-root test user. */
export const UNREADABLE_MODE = 0o000

export const OCTAL_RADIX = 8

export const BLOCKED_PACKET_REPLY = "BLOCKED: the addition contract contradicts INV-1"

export const signal = (): AbortSignal => new AbortController().signal

/** Offline models drive real nested tools, file writes, scoped commits and Git landing. */
/** Writes the math task's execution fixture, which its developer gate copies into `src/math.ts`. */
export async function writeMathExecution(path: string): Promise<void> {
  await mkdir(join(path, "execution"), { recursive: true })
  await writeFile(
    join(path, "execution/math.ts"),
    "export function add(a: number, b: number): number { return a + b }\n",
  )
}

export class PlanningApi {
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
  duplicatePacketResults: PromiseSettledResult<unknown>[] = []
  holdDiscovery?: () => Promise<void>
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

  private readonly root: string

  constructor(root: string) {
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
  get(input: { [SESSION_ID_FIELD]: string }): Promise<Record<string, unknown>> {
    return Promise.resolve({
      location: { directory: this.sessions.get(input.sessionID)?.directory ?? this.root },
      model: { [PROVIDER_ID_KEY]: "test", id: "main", variant: "medium" },
    })
  }
  move(input: { [SESSION_ID_FIELD]: string; directory: string }): Promise<void> {
    const session = this.sessions.get(input.sessionID)
    if (session) {
      session.directory = input.directory
    }
    return Promise.resolve()
  }
  environment(): Promise<void> {
    return Promise.resolve()
  }
  remove(): Promise<void> {
    return Promise.resolve()
  }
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
  wait(): Promise<void> {
    return Promise.resolve()
  }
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
  private async correctReviewReply(session: FakeSession): Promise<string> {
    this.correctionStarted?.()
    await this.holdCorrection?.()
    if (this.controls.has("malformedReview")) {
      return "ACCEPT"
    }
    if (this.controls.has("mutateCorrection")) {
      await writeFile(
        join(session.directory, "docs/plans/0001-math-core/STATUS.md"),
        "mutated during format correction",
      )
    }
    if (this.controls.has("changeReviewDecision")) {
      return EMPTY_PLANNING_REVIEW
    }
    const payload = this.reviewPayloads.get(session.id) ?? EMPTY_PLANNING_REVIEW
    if (this.controls.has("missingFindingsField")) {
      const review = JSON.parse(payload)
      let choice: "ACCEPT" | "REJECT"
      if (review.findings.length > 0) {
        choice = "REJECT"
      } else {
        choice = "ACCEPT"
      }
      return JSON.stringify({
        verdict: choice,
        recordedFindings: review.findings,
        findings: review.findings,
      })
    }
    return payload
  }
  private async respond(session: FakeSession, text: string): Promise<string> {
    if (text.startsWith("Format correction only, not another audit:")) {
      return await this.correctReviewReply(session)
    }
    if (session.title.startsWith("Architect: planning discovery")) {
      this.discoveryDirectory = session.directory
      this.discoveryStarted?.()
      await this.holdDiscovery?.()
      if (this.controls.has("mutateDiscovery")) {
        await writeFile(join(session.directory, "stray.txt"), "discovery must stay read-only")
      }
      return "Two plans: math-core owns addition; math-ui consumes it; no material user decision needed."
    }
    if (session.title.startsWith("Reviewer packet author:")) {
      const match = packetPathPattern.exec(text)
      if (!match) {
        throw new Error("missing packet path")
      }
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
        join(session.directory, "docs", "plans", match[1], "tasks", match[2]),
        this.packetContent(),
      )
      return "COMPLETE"
    }
    if (session.title.startsWith("Architect review:")) {
      return this.review(session)
    }
    return await this.authorPlan(session, text)
  }
  private packetContent(): string {
    if (this.controls.has("invalidPacket")) {
      return "invalid task"
    }
    if (this.controls.has("precomplete")) {
      return MATH_TASK_PACKET.replace("status: todo", "status: done")
    }
    if (this.controls.has("missingTaskChecks")) {
      return MATH_TASK_PACKET.replace(
        "checks: [{name: addition, command: 'bun run checks/math.ts'}]\n",
        "",
      )
    }
    return MATH_TASK_PACKET
  }
  /** The fake author's PLAN.md for `slug`, with `dependency` as its depends_on and the controls' checks. */
  private async writePlanRecord(path: string, slug: string, dependency: string[]): Promise<void> {
    await writeFile(
      join(path, "PLAN.md"),
      `---\ntoolchains: [bun, git]\nobjective: Add integer math\ndepends_on: ${JSON.stringify(dependency)}\nstatus: todo\npreflight_checks: [{name: baseline, command: "${this.baselineCommand()}"}]\nexecution_checks: [{name: execution, tasks: [addition], role: developer, operations: [edit], command: "bun run checks/math.ts", fixtures: [{source: "docs/plans/${slug}/execution/math.ts", target: "src/math.ts"}]}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "${this.integrationCommand(path)}"}]\n${(!this.controls.has("missingGroupChecks") && `checks: [{name: group, command: "${this.integrationCommand(path)}"}]\n`) || ""}---\n# Math\n\nImplement addition only.\n`,
    )
  }
  private async authorPlan(session: FakeSession, text: string): Promise<string> {
    const slug = planOwnerPattern.exec(text)?.[1]
    if (!slug) {
      throw new Error("missing plan owner")
    }
    await this.earlyRequests?.(session.id)
    // `driftDependencies` makes one math-ui pass drop its agreed prerequisite.
    const drift = slug.endsWith("math-ui") && this.controls.delete("driftDependencies")
    let dependency: string[]
    if (slug.endsWith("math-ui") && !drift) {
      dependency = ["0001-math-core"]
    } else {
      dependency = []
    }
    const path = join(session.directory, "docs", "plans", slug)
    await this.writePlanRecord(path, slug, dependency)
    await writeMathExecution(path)
    await writeFile(join(path, "ARCHITECTURE.md"), MATH_ARCHITECTURE)
    await writeFile(
      join(path, "STATUS.md"),
      (this.controls.has("precompletePlan") && "---\nstatus: completed\n---\n") ||
        "---\nstatus: todo\n---\n# Status\nNot started: 0/1\n",
    )
    if (this.controls.has("missingTasksDirectory")) {
      await rm(join(path, "tasks"), { recursive: true, force: true })
      return "BLOCKED: packet delegation unavailable"
    }
    if (this.controls.has("selfAuthoredPacket")) {
      await writeFile(join(path, "tasks", "0101-addition.md"), MATH_TASK_PACKET)
      return "BLOCKED: packet delegation unavailable"
    }
    if (this.controls.has("noDelegation")) {
      return "BLOCKED: packet delegation unavailable"
    }
    if (
      this.controls.has("reusePacket") &&
      text.includes("Clarify the public addition interface")
    ) {
      return "COMPLETE"
    }
    await this.invalidRequests?.(session.id)
    await this.checkpoint(session.id, path)
    const packet = {
      action: "packet",
      file: "0101-addition.md",
      instructions: "Add integer addition to src/math.ts and prove INV-1.",
    }
    if (this.controls.has("duplicatePacket")) {
      this.controls.delete("duplicatePacket")
      this.duplicatePacketResults = await Promise.allSettled([
        this.planner.execute(session.id, packet, signal()),
        this.planner.execute(session.id, packet, signal()),
      ])
    } else {
      await this.planner.execute(session.id, packet, signal())
    }
    if (this.controls.has("retirePacket")) {
      await this.retireObsoletePacket(session.id, text, packet)
    }
    await this.disturbDelegatedPackets(path, text)
    return "COMPLETE"
  }
  /** Plan-record changes an architect makes after delegation, selected by controls. */
  private async disturbDelegatedPackets(path: string, text: string): Promise<void> {
    // The first pass that corrects integration findings breaks the plan's static readiness
    // while staying structurally valid: it drops the mandatory integration checks.
    if (
      text.includes("Clarify the public addition interface") &&
      this.controls.delete("breakFirstCorrection")
    ) {
      const planPath = join(path, "PLAN.md")
      const plan = await readFile(planPath, "utf8")
      await writeFile(planPath, plan.replace(groupChecksLinePattern, ""))
    }
    // The initial authoring pass breaks static readiness the same way, before any review.
    if (text.includes("Initial authoring pass.") && this.controls.delete("breakInitialAuthoring")) {
      const planPath = join(path, "PLAN.md")
      const plan = await readFile(planPath, "utf8")
      await writeFile(planPath, plan.replace(groupChecksLinePattern, ""))
    }
    if (this.controls.has("undelegatedPacket")) {
      await writeFile(join(path, "tasks", "0102-extra.md"), MATH_TASK_PACKET)
    }
    if (this.controls.has("removedDelegatedPackets")) {
      await rm(join(path, "tasks"), { recursive: true, force: true })
    }
    if (this.controls.has("emptyDelegatedPackets")) {
      await rm(join(path, "tasks", "0101-addition.md"))
    }
  }
  /**
   * The initial pass delegates an extra packet that duplicates the addition task; the
   * correction pass that follows retires it, after exercising every retire refusal.
   */
  private async retireObsoletePacket(
    sessionId: string,
    text: string,
    packet: Record<string, string>,
  ): Promise<void> {
    if (text.includes("Initial authoring pass.")) {
      await this.planner.execute(sessionId, { ...packet, file: "0102-obsolete.md" }, signal())
      return
    }
    const concurrent = await Promise.allSettled([
      this.planner.execute(sessionId, packet, signal()),
      this.planner.execute(sessionId, { action: "retire", file: "0101-addition.md" }, signal()),
    ])
    const rejected = await Promise.allSettled(
      ["../0102-obsolete.md", "tasks/0102-obsolete.md", "0199-missing.md", undefined].map((file) =>
        this.planner.execute(sessionId, { action: "retire", file }, signal()),
      ),
    )
    const retired = await this.planner.execute(
      sessionId,
      { action: "retire", file: "0102-obsolete.md" },
      signal(),
    )
    this.retireOutcomes = { concurrent, rejected, retired }
  }
  private async checkpoint(sessionId: string, path: string): Promise<void> {
    await this.planner.execute(sessionId, { action: "checkpoint" }, signal())
    if (this.controls.delete("emptyExecution")) {
      await this.emptyExecution(sessionId, path)
    }
  }
  /**
   * Remove every tracked execution fixture while keeping the directory, re-checkpoint,
   * record what the branch still tracks, then restore the fixture for the rest of the pass.
   */
  private async emptyExecution(sessionId: string, path: string): Promise<void> {
    const fixturePath = join(path, "execution/math.ts")
    const content = await readFile(fixturePath, "utf8")
    await rm(fixturePath)
    await this.planner.execute(sessionId, { action: "checkpoint" }, signal())
    this.emptiedExecutionTracked = (await gitOk(path, ["ls-files", "--", "execution"])).trim()
    this.emptiedExecutionClean = await statusClean(path)
    await writeFile(fixturePath, content)
  }
  /**
   * The integration witness; `unreadableReviewScope` makes its last action plant an
   * unreadable untracked file in the planning checkout, so feasibility passes but the
   * following review snapshot hits a host read fault.
   */
  private integrationCommand(path: string): string {
    if (!this.controls.has("unreadableReviewScope")) {
      return "git diff --check"
    }
    const planted = join(path, "unreadable.txt")
    return `git diff --check && printf fault > '${planted}' && chmod ${UNREADABLE_MODE.toString(OCTAL_RADIX)} '${planted}'`
  }
  private baselineCommand(): string {
    if (this.controls.has("baseSensitivePreflight")) {
      return "test ! -f baseline-blocker"
    }
    if (this.controls.has("failedPreflight")) {
      return "test 24 -ge 31"
    }
    return "git diff --check"
  }
  private async review(session: FakeSession): Promise<string> {
    if (this.controls.has("mutateReview")) {
      await writeFile(
        join(session.directory, "docs", "plans", "0001-math-core", "STATUS.md"),
        "mutated",
      )
    }
    if (this.controls.has("malformedReview")) {
      return "ACCEPT"
    }
    const integration = session.title.includes("plan integration")
    const reject =
      this.controls.has("failReview") ||
      this.controls.has((integration && "rejectIntegrationOnce") || "rejectPlanOnce")
    let choice2: "rejectIntegrationOnce" | "rejectPlanOnce"
    if (integration) {
      choice2 = "rejectIntegrationOnce"
    } else {
      choice2 = "rejectPlanOnce"
    }
    this.controls.delete(choice2)
    let choice3: { severity: string; plan: string; message: string }[]
    if (reject) {
      choice3 = [
        {
          severity: "medium",
          plan: "0001-math-core",
          message: "Clarify the public addition interface.",
        },
      ]
    } else {
      choice3 = []
    }
    const reply = JSON.stringify({
      findings: choice3,
    })
    this.reviewPayloads.set(session.id, reply)
    const format = REVIEW_FORMATS.find(([mode]) => this.controls.has(mode))
    if (format) {
      return format[1](reply)
    }
    return reply
  }
}

/** Reviewer reply shapes selected by test controls, in priority order. */
export const REVIEW_FORMATS: [string, (reply: string) => string][] = [
  ["majorSeverityReview", (reply) => reply.replace('"severity":"medium"', '"severity":"major"')],
  [
    "unnumberedPlanReview",
    (reply) => reply.replace('"plan":"0001-math-core"', '"plan":"math-core"'),
  ],
  ["rawRejectionReview", () => "REJECT — blocking findings remain."],
  ["repairableReview", () => "ACCEPT — zero blocking findings."],
  [
    "missingFindingsField",
    (reply) => {
      const review = JSON.parse(reply)
      let choice4: "ACCEPT" | "REJECT"
      if (review.findings.length > 0) {
        choice4 = "REJECT"
      } else {
        choice4 = "ACCEPT"
      }
      return JSON.stringify({
        verdict: choice4,
        recordedFindings: review.findings,
      })
    },
  ],
  ["ambiguousReview", (reply) => `${reply}\n${JSON.stringify({ findings: [null] })}`],
  [
    "braceProseReview",
    (reply) =>
      `\`\`\`json\n${reply}\n\`\`\`\nVerified theme.text.feedback.{error,warning,success,info}.base.`,
  ],
  ["fencedReview", (reply) => `\`\`\`json\n${reply}\n\`\`\``],
  ["proseReview", (reply) => `Review complete.\n${reply}\nEnd of review.`],
]

export interface FakeSession {
  id: string
  [PARENT_ID_KEY]: string
  title: string
  directory: string
  messages: unknown[]
  model: unknown
  permissions: unknown
}
