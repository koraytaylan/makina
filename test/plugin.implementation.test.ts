import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { cp, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import type { ToolContext, Info as ToolInfo } from "@opencode/plugin/promise/tool"
import { approvalControlDir, liveApprovals } from "../src/approvalControl.ts"
import { attemptRecordDirectory } from "../src/attemptRecord.ts"
import {
  abortBackgroundRun,
  backgroundRunKey,
  backgroundRunOutcome,
  clearAutoResumeMarker,
  readAutoResumeMarker,
  SELF_REPAIR_REASON,
  trackBackgroundRun,
  writeAutoResumeMarker,
} from "../src/backgroundRun.ts"
import {
  acquireLock,
  LOCK_STALE_MS,
  loadCheckpoint,
  requestStop,
  slugDir,
  stopRequestPath,
  stopRequestReason,
} from "../src/checkpoint.ts"
import {
  APPROVE_COMMAND_NAME,
  IMPLEMENT_COMMAND_NAME,
  INIT_COMMAND_TEXT,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
  SUMMARY_COMMAND_NAME,
} from "../src/commandText.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { fixtureScratchRoot } from "../src/execution.ts"
import {
  MAKINA_DRAFTS_DIR_KEY,
  PARENT_ID_KEY,
  PROVIDER_ID_KEY,
  SESSION_ID_FIELD,
} from "../src/externalKeys.ts"
import { pathPresent } from "../src/fsPath.ts"
import { commitAll, gitOk, revParse } from "../src/git.ts"
import { hostEnvironment } from "../src/hostEnvironment.ts"
import {
  ANCHOR_TITLE_SUFFIX,
  anchorTitle,
  MAX_ANCHOR_STARTS,
} from "../src/opencode/locationAnchor.ts"
import { anchorFailureNotice, setupMakina } from "../src/opencode/plugin.ts"
import { MAX_TASK_TOUCHES } from "../src/plan.ts"
import {
  createPlanningBranch,
  listPlanningRecords,
  savePlanningRecord,
} from "../src/planningBranch.ts"
import {
  INIT_MOVE_UNAVAILABLE_REFUSAL,
  MAX_AUTO_RESUME_ATTEMPTS,
  type MakinaSetupOptions,
  type MakinaTool,
  startedRunText,
  startMakina,
} from "../src/plugin.ts"
import { repositoryIdentity } from "../src/stateHome.ts"
import type { TaskProgress } from "../src/taskOrchestrator.ts"
import { bindVerification, clearVerification } from "../src/verification.ts"
import { completeReport } from "./developerReport.ts"
import { assignEnv, withEnv, withStateHome } from "./env.ts"
import { initTestRepository, removeFixtures, scratchDirectories } from "./execution.ts"
import { neutralView } from "./neutralSession.ts"
import { makinaHost, pluginRegistry, withPluginHooks } from "./pluginHooks.ts"
import { runTaskModel } from "./taskModel.ts"
import { pollUntil } from "./timing.ts"

/**
 * Each scenario drives plugin load, admission, auto-repair and resume through real
 * repositories; bun's 5 s default fails them on wall-clock time under a loaded host.
 */
const IMPLEMENTATION_TEST_TIMEOUT_MS = 30_000
setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)

const scratch = scratchDirectories("makina-command-")

/** Fast caps and a task proof no work can pass, so the run fails once its retries are spent. */
const FAILING_PROOF_SETTINGS =
  '[caps]\nagent_retries = 1\nagent_retry_backoff_ms = 1\ndeveloper_retries = 1\n[[gates]]\nname = "proof"\nscope = "task"\ncommand = "false"\n'
/** The fixture's passable task proof. */
const PASSING_PROOF_SETTINGS =
  '[[gates]]\nname = "proof"\nscope = "task"\ncommand = "test -f src/result.ts"\n'
/** An architecture record with the feasibility table an implementation-ready plan needs. */
const READY_ARCHITECTURE =
  "# Architecture\n\n## Invariants\n\nNone — no shared invariants.\n\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| result | One new module with no shared state | The baseline tree has no whitespace errors | baseline |\n\n## State\n\nNone — no state.\n\n## Untrusted inputs\n\nNone — no input.\n"
/** An architecture record without a feasibility table, enough for every run except a repair. */
const PLAIN_ARCHITECTURE =
  "# Architecture\n\n## Invariants\n\nNone — no shared invariants.\n\n## State\n\nNone — no state.\n\n## Untrusted inputs\n\nNone — no input.\n"
/** The baseline preflight an implementation-ready plan declares, matching {@link READY_ARCHITECTURE}. */
const READY_PREFLIGHT = 'preflight_checks: [{name: baseline, command: "git diff --check"}]\n'
/** Title of the coordinator every repair, automatic or requested, spawns. */
const REPAIR_ORCHESTRATOR_TITLE = "Repair orchestrator: Makina repair"
/** Title prefixes of the repair roles the coordinator drives; the host appends the model. */
const REPAIR_ROLE_TITLES = [
  ["Architect: Makina repair", "architect"],
  ["Architect review: Makina repair", "reviewer"],
] as const

const EXPECTED_ROLE_CHILDREN = 4
const RESULT_SLUG = "0001-result"
const AUTO_RESUME_POLLS = 200
const AUTO_RESUME_POLL_MS = 25
/** A lock-wait budget that a still-held lock exhausts within a few milliseconds. */
const TINY_LOCK_WAIT = { retries: 2, baseDelayMs: 5, maxDelayMs: 10 }
/** A lock-wait budget whose first retry delay far outlasts the test timeout unless an unload cuts it short. */
const LONG_LOCK_WAIT = { retries: 2, baseDelayMs: 600_000, maxDelayMs: 600_000 }
/** Time for an auto-resume to probe its held lock and enter the first retry delay. */
const LOCK_WAIT_ENTRY_MS = 250
/** Longer than the plugin's first lock retry delays, so a held lock is observed while waiting. */
const LOCK_HOLD_MS = 800
/** Polls the anchor test spends waiting for the run's anchor to be admitted. */
const ANCHOR_POLLS = 200
const ANCHOR_POLL_MS = 10
/** Width of the numeric prefix that names a plan's workstream. */
const PLAN_NUMBER_LENGTH = 4
/** Global planning owner registry shared by every plugin instance in this process. */
const PLANNING_REGISTRY_KEY = Symbol.for("opencode-makina.planning-owners")
/** Margin past the staleness window, so the lock's owner is inspected rather than trusted. */
const STALE_LOCK_MARGIN_MS = 60_000
/** Directory prefix of each command test's private `XDG_STATE_HOME`. */
const COMMAND_STATE_PREFIX = "makina-command-state-"
/** Unload hooks of every plugin instance a test set up; each runs at most once. */
const disposers = new Set<() => Promise<void>>()
let root = ""

afterEach(async () => {
  // Each instance's unload aborts and drains only the runs it owns.
  await Promise.all([...disposers].map((dispose) => dispose()))
  disposers.clear()
  if (root) {
    await removeFixtures([root])
  }
})

/** Real Git fixture with one approved packet and a host-run proof, optionally with other factory settings. */
async function repository(
  settings = PASSING_PROOF_SETTINGS,
  readiness = { preflight: "", architecture: PLAIN_ARCHITECTURE },
): Promise<void> {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  root = await mkdtemp(join(fixtureScratchRoot(), "makina-command-"))
  const plan = join(root, "docs/plans/0001-result")
  await mkdir(join(plan, "tasks"), { recursive: true })
  await mkdir(join(root, "src"))
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".gitignore"), "/.makina/factory/\n")
  await writeFile(join(root, ".makina/factory.toml"), `base_branch = "main"\n${settings}`)
  await writeFile(
    join(plan, "PLAN.md"),
    `---\ntoolchains: [bun, git]\nobjective: Create the result module\ndepends_on: []\nstatus: todo\n${readiness.preflight}checks: [{name: integration-whitespace, command: "git diff --check"}]\nexecution_checks: [{name: execution, tasks: [result], role: developer, operations: [edit], command: "git diff --check"}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\n---\n# Result\n`,
  )
  await writeFile(join(plan, "ARCHITECTURE.md"), readiness.architecture)
  await writeFile(join(plan, "STATUS.md"), "---\nstatus: todo\n---\nNot started\n")
  await writeFile(
    join(plan, "tasks/0101-result.md"),
    `---
id: result
title: Create result module
workstream: "0001"
kind: task
depends_on: []
gated: false
touches: [src/result.ts]
status: todo
merged_as: ""
checks: [{name: whitespace, command: "git diff --check"}]
---
# Create result module

**Steps:**
1. Create src/result.ts exporting result.

- **Done when:** \`test -f src/result.ts\` exits 0.
`,
  )
  await initTestRepository(root)
  await commitAll(root, "chore: fixture")
}

class CommandSessions {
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
    this.directories.set(id, root)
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
      location: { directory: this.directories.get(input.sessionID) ?? root },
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

async function command(
  api: CommandSessions,
  enabled = true,
  catalog: () => Promise<unknown> = async () => ({
    data: [{ [PROVIDER_ID_KEY]: "test", id: "chosen", enabled, variants: [] }],
  }),
  host: { directory?: string; setup?: MakinaSetupOptions } = {},
) {
  const { directory = root, setup = {} } = host
  const { context, commands, tools } = pluginRegistry({
    session: api,
    location: { directory },
    model: { list: catalog },
  })
  const hooks = withPluginHooks(context)
  const instance = Promise.withResolvers<() => Promise<void>>()
  latestInstanceUnload = instance.promise
  const unload = await setupMakina(hooks.context, setup)
  instance.resolve(unload)
  let unloading: Promise<void> | undefined
  const dispose = (): Promise<void> => {
    unloading ??= unload()
    return unloading
  }
  disposers.add(dispose)
  const selected = commands.get(IMPLEMENT_COMMAND_NAME)
  if (!selected) {
    throw new Error("implementation command missing")
  }
  const tool = tools.get("implement")
  if (!tool) {
    throw new Error("factory tool missing")
  }
  const stop = commands.get(STOP_PLAN_COMMAND_TEXT.name)
  if (!stop) {
    throw new Error("stop command missing")
  }
  api.taskTool = tools.get("task")
  if (!api.taskTool) {
    throw new Error("task tool missing")
  }
  return { command: selected, tool, stop, dispose, commands, tools, shell: hooks.shell }
}

async function executeFactory(
  tool: ToolInfo | MakinaTool,
  options: { input?: unknown; signal?: AbortSignal } = {},
): Promise<string> {
  const result = await tool.execute(options.input ?? { plan: "1" }, {
    [SESSION_ID_FIELD]: "parent",
    signal: options.signal ?? new AbortController().signal,
    progress: () => Promise.resolve(),
  } as unknown as ToolContext)
  if (typeof result.content !== "string") {
    throw new Error("expected textual factory outcome")
  }
  if (!result.content.startsWith("Makina implementation started")) {
    return result.content
  }
  // The admission notice must describe the dashboard's immediate stop, not a deferred safe stop.
  if (!result.content.includes("Makina dashboard, where the run can be stopped immediately.")) {
    throw new Error(`admission notice misdescribes the dashboard stop: ${result.content}`)
  }
  const outcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  if (!outcome) {
    throw new Error("background factory outcome is missing")
  }
  return outcome.catch((error) => `Makina factory failed: ${errorMessage(error)}`)
}

test("the admission notice names the host's own progress view and stop command", () => {
  const started = "Makina implementation started in the background for docs/plans/0001-result; "
  const finished =
    " The verified final report will arrive in this conversation when the run settles."
  expect(startedRunText("docs/plans/0001-result", "code-mode")).toBe(
    `${started}progress stays visible in the Makina dashboard, where the run can be stopped immediately.${finished}`,
  )
  expect(startedRunText("docs/plans/0001-result", "direct")).toBe(
    `${started}progress stays visible in the Makina dashboard pane of an interactive session and in the /${SUMMARY_COMMAND_NAME} text summary, where /${STOP_PLAN_COMMAND_TEXT.name} docs/plans/0001-result stops the run immediately.${finished}`,
  )
})

test("implementation command is recorded before returning and never waits for factory work", async () => {
  await repository()
  const api = new CommandSessions()
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME} 1` },
    delivery: "queue",
  } as never)
  expect(api.parentPrompts[0]).toStartWith(`/${IMPLEMENT_COMMAND_NAME} 1\n`)
  expect(api.parentPrompts[0]).toContain('call makina_implement exactly once with {"plan":"1"}')
  expect(api.parentPrompts[0]).toContain("do not acknowledge them individually")
  expect(api.parentInputs[0]?.delivery).toBe("queue")
  expect((await api.context({ [SESSION_ID_FIELD]: "parent" }))[0]).toMatchObject({ type: "user" })
  expect(api.children).toEqual([])
  expect(await Bun.file(join(root, ".makina/factory/0001-result/state.json")).exists()).toBe(false)
})

test(`${STOP_PLAN_COMMAND_TEXT.name} writes the kill-switch marker for the requested run`, async () => {
  await repository()
  const api = new CommandSessions()
  const { stop } = await command(api)
  const release = await acquireLock(root, RESULT_SLUG)
  try {
    await stop.execute({
      [SESSION_ID_FIELD]: "parent",
      prompt: { text: `/${STOP_PLAN_COMMAND_TEXT.name} 1` },
      delivery: "steer",
    } as never)
    expect(await stopRequestReason(root, RESULT_SLUG)).toBe(
      `stop requested from /${STOP_PLAN_COMMAND_TEXT.name}`,
    )
    expect(await api.waitForNoticeContaining("Stop requested for 0001-result")).toMatchObject({
      resume: false,
    })
    expect(api.parentPrompts).toEqual([])
  } finally {
    await release()
  }
})

test(`a bare ${STOP_PLAN_COMMAND_TEXT.name} shows its usage without a host lookup or stop marker`, async () => {
  await repository()
  const api = new CommandSessions()
  const { stop } = await command(api)
  // Any session-directory lookup would fail and turn the notice into a stop failure.
  api.failParentLookup = true
  const release = await acquireLock(root, RESULT_SLUG)
  try {
    await stop.execute({
      [SESSION_ID_FIELD]: "parent",
      prompt: { text: `/${STOP_PLAN_COMMAND_TEXT.name}` },
      delivery: "steer",
    } as never)
    expect(
      await api.waitForNoticeContaining(
        `Usage: /${STOP_PLAN_COMMAND_TEXT.name} <plan> — e.g. /${STOP_PLAN_COMMAND_TEXT.name} 1`,
      ),
    ).toMatchObject({ resume: false })
    expect(api.notices.some((notice) => JSON.stringify(notice).includes("stop failed"))).toBe(false)
    expect(api.parentPrompts).toEqual([])
    expect(await Bun.file(stopRequestPath(root, RESULT_SLUG)).exists()).toBe(false)
  } finally {
    await release()
  }
})

test(`${STOP_PLAN_COMMAND_TEXT.name} refuses when no run is active`, async () => {
  await repository()
  const api = new CommandSessions()
  const { stop } = await command(api)
  await stop.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${STOP_PLAN_COMMAND_TEXT.name} 1` },
    delivery: "steer",
  } as never)
  expect(
    await api.waitForNoticeContaining("Makina stop failed: no active Makina run"),
  ).toMatchObject({ resume: false })
  expect(api.parentPrompts).toEqual([])
  expect(await Bun.file(stopRequestPath(root, RESULT_SLUG)).exists()).toBe(false)
})

test("host-managed implementation tool keeps role packets out of the parent and returns a verified report", async () => {
  await repository()
  const api = new CommandSessions()
  const { command: implement, tool } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: "1" },
    delivery: "queue",
  } as never)
  const report = await executeFactory(tool)
  expect(api.children).toHaveLength(EXPECTED_ROLE_CHILDREN)
  expect(api.interrupted).toHaveLength(EXPECTED_ROLE_CHILDREN)
  const commands = api.parentPrompts.filter((text) => !text.startsWith("[makina final report"))
  expect(commands).toHaveLength(1)
  expect(commands[0]).toStartWith(`/${IMPLEMENT_COMMAND_NAME} 1\n`)
  expect(report).toContain("completed: plan 0001-result")
  expect(tool.options?.permission).toBe("makina_implement")
  expect(
    api.children
      .filter((child) => !String(child.title).startsWith("Architect:"))
      .every((child) =>
        (child.permissions as Array<{ action: string; effect: string }>).some(
          (rule) => rule.action === "makina_implement" && rule.effect === "deny",
        ),
      ),
  ).toBe(true)
  expect(api.notices.some((notice) => String(notice.text).includes("started on test/chosen"))).toBe(
    true,
  )
  expect(
    api.notices.some((notice) =>
      String(notice.description).includes("result started on test/chosen"),
    ),
  ).toBe(true)
  expect(api.notices.some((notice) => notice.description === "Task result: develop.")).toBe(true)
  expect(api.notices.some((notice) => notice.description === "Task result: review.")).toBe(true)
  expect(
    api.notices.some((notice) => String(notice.description).startsWith("Task result done:")),
  ).toBe(true)
  expect(
    api.notices.every((notice) => notice.resume === false && notice.delivery === "steer"),
  ).toBe(true)
  expect(api.notices.every((notice) => notice.sessionID !== "child-1")).toBe(true)
  expect((await gitOk(root, ["status", "--porcelain"])).trim()).toBe("")
})

test("visible progress during a running factory produces only its final main-chat reply, not deferred acknowledgements", async () => {
  await repository()
  const api = new CommandSessions()
  const { command: implement, tool } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: "1" },
    delivery: "steer",
  } as never)
  const report = await executeFactory(tool)
  api.completeMainTurn(report)
  expect(report).toContain("completed: plan 0001-result")
  expect(api.parentReplies).toEqual([report])
  expect(api.parentPrompts.filter((text) => !text.startsWith("[makina final report"))).toHaveLength(
    1,
  )
  expect(
    api.notices.some((notice) => String(notice.description).includes("integration review")),
  ).toBe(true)
  expect(
    api.notices.some((notice) => String(notice.description).startsWith("Task result done:")),
  ).toBe(true)
  expect(
    api.notices.every((notice) => notice.delivery === "steer" && notice.resume === false),
  ).toBe(true)
})

test("a failed final report delivery does not change the verified outcome", async () => {
  await repository()
  const api = new CommandSessions()
  const { command: implement, tool } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: "1" },
    delivery: "steer",
  } as never)
  api.failAdmission = true
  const report = await executeFactory(tool)
  expect(api.parentPrompts.filter((text) => !text.startsWith("[makina final report"))).toHaveLength(
    1,
  )
  expect(report).toContain("completed: plan 0001-result")
  expect(report).not.toContain("Makina factory failed")
  expect(await Bun.file(join(root, "docs/plans/0001-result/STATUS.md")).text()).toContain(
    "status: completed",
  )
})

test("disabled inherited models refuse without spawning or mutating the repository", async () => {
  await repository()
  const api = new CommandSessions()
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const { command: implement, tool } = await command(api, false)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: "1" },
    delivery: "queue",
  } as never)
  const report = await executeFactory(tool)
  expect(api.children).toEqual([])
  expect(report).toStartWith(
    "Makina factory refused to start: orchestrator/developer/reviewer/architect model test/chosen is unavailable",
  )
  expect(report).not.toContain("refused: refused")
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
})

test("an invalid auto-resume target is labelled a refusal, not a failure", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  await writeFile(join(root, ".makina/factory.toml"), "concurrency = = 2\n")
  await command(api)
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(resumeNotice(api)).toContain("auto-resume refused: factory.toml is not valid TOML")
  // A refusal keeps the marker with one reload attempt spent, so a corrected plan resumes.
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toMatchObject({
    attempts: 2,
    reason: "plugin unloaded",
  })
})

test.each([
  { plan: "docs/plans/missing", config: undefined, cause: "plan directory not found" },
  { plan: "1", config: "concurrency = = 2\n", cause: "factory.toml is not valid TOML" },
])("the factory tool refuses before admission: $cause", async ({ plan, config, cause }) => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  if (config !== undefined) {
    await writeFile(join(root, ".makina/factory.toml"), config)
  }
  const report = await executeFactory(tool, { input: { plan } })
  expect(report).toStartWith(`Makina factory refused to start: ${cause}`)
  expect(await admissionTrace(api)).toEqual(notAdmitted(before))
})

test.each([
  { plan: "docs/plans/missing", config: undefined },
  { plan: "1", config: "concurrency = = 2\n" },
])("a refused factory start answers as a failed result: $plan", async ({ plan, config }) => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  if (config !== undefined) {
    await writeFile(join(root, ".makina/factory.toml"), config)
  }
  const result = await tool.execute({ plan }, {
    [SESSION_ID_FIELD]: "parent",
    signal: new AbortController().signal,
    progress: () => Promise.resolve(),
  } as unknown as ToolContext)
  expect(result).toMatchObject({ failed: true })
  expect(result.content).toStartWith("Makina factory refused to start:")
})

test("failed command admission cannot start a hidden factory run", async () => {
  await repository()
  const api = new CommandSessions()
  api.failAdmission = true
  const { command: implement } = await command(api)
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: "1" },
    delivery: "steer",
  } as never)
  expect(api.lastNotice()).toContain(
    "Makina implementation handoff failed: prompt admission unavailable",
  )
  expect(api.children).toEqual([])
  expect(await api.context({ [SESSION_ID_FIELD]: "parent" })).toEqual([])
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
})

test.each([{}, { plan: "" }, { plan: 1 }])(
  "factory tool refuses malformed input %j",
  async (input) => {
    await repository()
    const api = new CommandSessions()
    const { tool } = await command(api)
    expect(await executeFactory(tool, { input })).toBe(
      "Makina factory refused to start: plan is required",
    )
    expect(api.children).toEqual([])
  },
)

test("an already interrupted factory tool does not start work or mutate Git", async () => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  const controller = new AbortController()
  controller.abort()
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  expect(await executeFactory(tool, { signal: controller.signal })).toContain(
    "stopped safely before starting",
  )
  expect(api.children).toEqual([])
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
})

test("a tool-call interruption does not abort the background run or discard its landing", async () => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  const controller = new AbortController()
  api.onDevelop = () => controller.abort()
  expect(await executeFactory(tool, { signal: controller.signal })).toContain(
    "completed: plan 0001-result",
  )
  const state = await Bun.file(join(root, ".makina/factory/0001-result/state.json")).json()
  expect(state.phase).toBe("landed")
  expect(state.tasks.result.stage).toBe("done")
})

test("a background implementation run holds a location anchor in its invoking conversation until it settles", async () => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  let heldWhileRunning = false
  api.onDevelop = async () => {
    await pollUntil(() => api.anchorPrompts.length === 1, {
      attempts: ANCHOR_POLLS,
      intervalMs: ANCHOR_POLL_MS,
    })
    heldWhileRunning = api.anchorInterrupts.length === 0 && api.removedAnchors.length === 0
  }
  expect(await executeFactory(tool)).toContain("completed: plan 0001-result")
  await api.waitForReportContaining("completed: plan 0001-result")
  expect(heldWhileRunning).toBe(true)
  // The anchor inherits the invoking session's location and model; it names no location of its own.
  expect(api.anchors).toMatchObject([
    {
      [PARENT_ID_KEY]: "parent",
      title: anchorTitle(RESULT_SLUG),
      model: { [PROVIDER_ID_KEY]: "test", id: "chosen" },
    },
  ])
  expect(api.anchorInterrupts).toEqual(["anchor-1"])
  expect(api.removedAnchors).toEqual(["anchor-1"])
  expect(api.lastNotice() ?? "").not.toContain("could not keep this location loaded")
})

test("an auto-resumed run holds a new location anchor and releases it before its final report", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  await command(api)
  const resumed = await resumedOutcome(interruptedOutcome)
  expect(await resumed).toContain("completed: plan 0001-result")
  await api.waitForReportContaining("completed: plan 0001-result")
  const title = anchorTitle(RESULT_SLUG)
  expect(api.anchors.map((anchor) => anchor.title)).toEqual([title, title])
  expect(api.removedAnchors).toEqual(["anchor-1", "anchor-2"])
  expect(api.removedAnchorsAtReports).toEqual([api.removedAnchors.length])
})

test("a host that can neither move a session nor anchor a location registers every tool before every command and still reports a run", async () => {
  await repository()
  const api = new CommandSessions()
  const { host, registrations, tools, commands } = makinaHost(neutralView(api), root)
  disposers.add(await startMakina(host))
  expect(registrations).toEqual([
    "tool validate_plan",
    "tool plan",
    "tool config",
    "tool implement",
    "tool task",
    "tool repair",
    "tool repair_feedback",
    `command ${INIT_COMMAND_TEXT.name}`,
    `command ${IMPLEMENT_COMMAND_NAME}`,
    `command ${PLAN_COMMAND_NAME}`,
    `command ${APPROVE_COMMAND_NAME}`,
    `command ${REPAIR_COMMAND_NAME}`,
    `command ${STOP_PLAN_COMMAND_TEXT.name}`,
  ])
  api.taskTool = tools.get("task")
  const implement = tools.get("implement")
  if (!implement) {
    throw new Error("factory tool missing")
  }
  expect(await executeFactory(implement)).toContain("completed: plan 0001-result")
  await api.waitForReportContaining("completed: plan 0001-result")
  expect(api.anchors).toEqual([])
  expect(api.notices.map((notice) => String(notice.description))).not.toContainEqual(
    expect.stringContaining("could not keep this location loaded"),
  )
  const head = await revParse(root, "HEAD")
  await runCommand(commands, INIT_COMMAND_TEXT.name, { text: `/${INIT_COMMAND_TEXT.name} fresh` })
  expect(api.lastNotice()).toBe(`Makina initialization failed: ${INIT_MOVE_UNAVAILABLE_REFUSAL}`)
  expect(existsSync(join(root, "fresh"))).toBe(false)
  expect(await revParse(root, "HEAD")).toBe(head)
})

test("unload removes every tool it installed, after the runs have drained", async () => {
  await repository()
  const api = new CommandSessions()
  const { host, tools } = makinaHost(neutralView(api), root)
  const unload = await startMakina(host)
  expect(tools.size).toBeGreaterThan(0)
  await unload()
  expect([...tools.keys()]).toEqual([])
})

test("a run whose location cannot be anchored still completes and tells the conversation why", async () => {
  await repository()
  const api = new CommandSessions()
  api.failAnchorCreation = true
  const { tool } = await command(api)
  expect(await executeFactory(tool)).toContain("completed: plan 0001-result")
  const notice = await api.waitForNoticeContaining("could not keep this location loaded")
  expect(String(notice.description)).toBe(
    anchorFailureNotice(
      "docs/plans/0001-result",
      `anchor creation unavailable; ${MAX_ANCHOR_STARTS} anchor sessions ended before the run settled`,
    ),
  )
  expect(api.anchors).toHaveLength(MAX_ANCHOR_STARTS)
})

test("a run that settles failed is repaired automatically in its conversation until a stop ends the repair", async () => {
  // A proof no work can pass fails the run once its retries are spent.
  await repository(FAILING_PROOF_SETTINGS)
  const api = new CommandSessions()
  const { tool } = await command(api)
  let repairs = 0
  api.onRepair = async () => {
    repairs += 1
    await requestStop(root, RESULT_SLUG, "dashboard")
  }
  expect(await executeFactory(tool)).toStartWith("failed:")
  const notice = await api.waitForNoticeContaining("is repairing the run of docs/plans/0001-result")
  expect(String(notice.description)).toContain("automatically (attempt 1)")
  const report = await api.waitForReportContaining("Automatic repair stopped:")
  expect(report).toContain("Makina factory report for docs/plans/0001-result:")
  expect(report).toContain("failed:")
  expect(repairs).toBe(1)
  const repair = api.children.find((child) => String(child.title).startsWith("Repair orchestrator"))
  expect(repair?.parentID).toBe("parent")
  // The anchor held the location through the repair and was released only after it.
  expect(api.removedAnchors).toEqual(["anchor-1"])
})

test("a manual start is refused while an automatic repair owns the failed run", async () => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  await mkdir(slugDir(root, RESULT_SLUG), { recursive: true })
  await writeFile(
    join(slugDir(root, RESULT_SLUG), "self-repair.lock"),
    JSON.stringify({ pid: process.pid }),
  )
  expect(await executeFactory(tool)).toBe(
    `Makina factory refused to start: makina is repairing docs/plans/0001-result automatically and starts it itself; stop the repair with /${STOP_PLAN_COMMAND_TEXT.name} docs/plans/0001-result to take over`,
  )
  expect(api.children).toEqual([])
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
})

test("a plugin reload during an automatic repair leaves a marker the next instance continues", async () => {
  await repository(FAILING_PROOF_SETTINGS)
  const api = new CommandSessions()
  const { tool, dispose } = await command(api)
  let repairs = 0
  const unloaded = Promise.withResolvers<void>()
  api.onRepair = () => {
    repairs += 1
    if (repairs === 1) {
      // Unload asynchronously: the instance drains this very repair.
      setTimeout(() => dispose().then(unloaded.resolve, unloaded.reject), 0)
      return
    }
    return requestStop(root, RESULT_SLUG, "dashboard")
  }
  expect(await executeFactory(tool)).toStartWith("failed:")
  await unloaded.promise
  await api.waitForNoticeContaining("automatic repair of docs/plans/0001-result was interrupted")
  expect(readAutoResumeMarker(root, RESULT_SLUG)?.reason).toBe(SELF_REPAIR_REASON)
  expect(factoryReports(api)).toEqual([])
  await command(api)
  const report = await api.waitForReportContaining("Automatic repair stopped:")
  // The next instance repaired the failed run instead of rerunning it.
  expect(repairs).toBe(2)
  expect(report).toContain("failed:")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

/** Bounded wait for the repair hook of each reloaded instance to fire and drain. */
const REPAIR_INTERRUPT_POLL = { attempts: 400, intervalMs: 5 }

test("each reload that interrupts an automatic repair adds one attempt to its marker", async () => {
  await repository(FAILING_PROOF_SETTINGS)
  const api = new CommandSessions()
  let disposeInstance: () => Promise<void> = () => Promise.resolve()
  let interruptions = 0
  const disposals: Promise<void>[] = []
  api.onRepair = () => {
    interruptions += 1
    const dispose = disposeInstance
    setTimeout(() => disposals.push(dispose()), 0)
  }
  const first = await command(api)
  disposeInstance = first.dispose
  expect(await executeFactory(first.tool)).toStartWith("failed:")
  expect(
    await pollUntil(() => interruptions === 1 && disposals.length === 1, {
      ...REPAIR_INTERRUPT_POLL,
    }),
  ).toBe(true)
  await Promise.all(disposals)
  expect(
    await pollUntil(
      () => readAutoResumeMarker(root, RESULT_SLUG)?.attempts === 1,
      REPAIR_INTERRUPT_POLL,
    ),
  ).toBe(true)
  const second = await command(api)
  disposeInstance = second.dispose
  expect(
    await pollUntil(() => interruptions === 2 && disposals.length === 2, {
      ...REPAIR_INTERRUPT_POLL,
    }),
  ).toBe(true)
  await Promise.all(disposals)
  expect(
    await pollUntil(
      () => readAutoResumeMarker(root, RESULT_SLUG)?.attempts === 2,
      REPAIR_INTERRUPT_POLL,
    ),
  ).toBe(true)
})

test("a failed run no instance repairs is adopted on the next load unless its repair was stopped", async () => {
  await repository(FAILING_PROOF_SETTINGS)
  const api = new CommandSessions()
  const { tool, dispose } = await command(api)
  let repairs = 0
  api.onRepair = async () => {
    repairs += 1
    await requestStop(root, RESULT_SLUG, "dashboard")
  }
  expect(await executeFactory(tool)).toStartWith("failed:")
  await api.waitForReportContaining("Automatic repair stopped:")
  await dispose()
  // The stopped repair's kill-switch marker keeps the failed run out of adoption.
  const declined = await command(api)
  await declined.dispose()
  expect(repairs).toBe(1)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
  // Without it the failed run is unsupervised, as one that failed before a makina
  // with automatic repair loaded, and the next load repairs it.
  await rm(stopRequestPath(root, RESULT_SLUG), { force: true })
  await command(api)
  await api.waitForNoticeContaining("automatically (attempt 1)")
  expect(await eventually(() => factoryReports(api).length === 2)).toBe(true)
  expect(repairs).toBe(2)
  expect(factoryReports(api)[1]).toContain("Automatic repair stopped:")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("a failed run is repaired automatically, resumed, and reported once, when it completes", async () => {
  await repository(FAILING_PROOF_SETTINGS, {
    preflight: READY_PREFLIGHT,
    architecture: READY_ARCHITECTURE,
  })
  const api = new CommandSessions()
  const { tool, tools } = await command(api)
  const recovery = tools.get("repair")
  if (!recovery) {
    throw new Error("repair tool missing")
  }
  api.repairWorker = async (role) => {
    if (role === "reviewer") {
      return JSON.stringify({
        verdict: "ACCEPT",
        findings: [],
        targets: [RESULT_SLUG],
        checks: [{ command: "git diff --check", exitCode: 0, output: "" }],
      })
    }
    // The repair corrects the impossible proof in the local, ignored factory settings and
    // preserves the failed task's work through the host's locked recovery.
    await writeFile(
      join(root, ".makina/factory.toml"),
      `base_branch = "main"\n${PASSING_PROOF_SETTINGS}`,
    )
    await recovery.execute({ plan: "1" }, {
      [SESSION_ID_FIELD]: "parent",
      signal: new AbortController().signal,
      progress: () => Promise.resolve(),
    } as unknown as ToolContext)
    return completeReport("Replaced the impossible task proof; the failed task's gate now passes.")
  }
  expect(await executeFactory(tool)).toStartWith("failed:")
  const report = await api.waitForReportContaining("completed: plan 0001-result")
  // The failure was repaired rather than reported; only the completed run is.
  expect(factoryReports(api)).toEqual([report])
  expect(
    api.children.filter((child) => String(child.title).startsWith(REPAIR_ORCHESTRATOR_TITLE)),
  ).toHaveLength(1)
  expect(await Bun.file(join(root, "docs/plans/0001-result/STATUS.md")).text()).toContain(
    "status: completed",
  )
})

/** The fixture's task record, and its touches widened past the junior-task bounds. */
const RESULT_TASK_PATH = "docs/plans/0001-result/tasks/0101-result.md"
const EXACT_TOUCH = "touches: [src/result.ts]"
const BROAD_TOUCHES = `touches: [${Array.from({ length: MAX_TASK_TOUCHES + 1 }, (_, index) => `src/result${index}.ts`).join(", ")}]`

/** Commit too many touches into the fixture task, so admission refuses the plan for its own defect. */
async function commitBroadTouches(): Promise<void> {
  const path = join(root, RESULT_TASK_PATH)
  await writeFile(path, (await readFile(path, "utf8")).replace(EXACT_TOUCH, BROAD_TOUCHES))
  await commitAll(root, "docs: broaden the task touches")
}

test("a start refused for a defect of the plan is repaired automatically, then started and reported once", async () => {
  await repository(PASSING_PROOF_SETTINGS, {
    preflight: READY_PREFLIGHT,
    architecture: READY_ARCHITECTURE,
  })
  await commitBroadTouches()
  const api = new CommandSessions()
  const { tool } = await command(api)
  api.repairWorker = async (role) => {
    if (role === "reviewer") {
      return JSON.stringify({
        verdict: "ACCEPT",
        findings: [],
        targets: [RESULT_SLUG],
        checks: [{ command: "git diff --check", exitCode: 0, output: "" }],
      })
    }
    // The repair narrows the task to the one file it edits and commits the corrected record.
    const path = join(root, RESULT_TASK_PATH)
    await writeFile(path, (await readFile(path, "utf8")).replace(BROAD_TOUCHES, EXACT_TOUCH))
    await commitAll(root, "docs: name the task's exact touch")
    return completeReport("Narrowed the task's touches to the one file it edits.")
  }
  const started = await executeFactory(tool)
  expect(started).toStartWith(
    "Makina could not start docs/plans/0001-result yet: pending tasks exceed the junior-task bounds",
  )
  expect(started).toContain("Makina is repairing the plan automatically")
  const notice = await api.waitForNoticeContaining("is repairing the run of docs/plans/0001-result")
  expect(String(notice.description)).toContain("junior-task bounds")
  const report = await api.waitForReportContaining("completed: plan 0001-result")
  expect(factoryReports(api)).toEqual([report])
  expect(
    api.children.filter((child) => String(child.title).startsWith(REPAIR_ORCHESTRATOR_TITLE)),
  ).toHaveLength(1)
})

test("a stopped repair of a refused start reports the refusal and the stop without starting the run", async () => {
  await repository()
  await commitBroadTouches()
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const api = new CommandSessions()
  const { tool } = await command(api)
  api.onRepair = () => requestStop(root, RESULT_SLUG, "dashboard")
  expect(await executeFactory(tool)).toContain("Makina is repairing the plan automatically")
  const report = await api.waitForReportContaining("Automatic repair stopped:")
  expect(report).toContain(
    "Makina factory report for docs/plans/0001-result:\n\nrefused: pending tasks exceed the junior-task bounds",
  )
  expect(factoryReports(api)).toEqual([report])
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
  expect(await loadCheckpoint(root, RESULT_SLUG)).toBeUndefined()
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("a dashboard stop request stops the background run and resume completes", async () => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  api.onDevelop = () => requestStop(root, RESULT_SLUG, "dashboard")
  expect(await executeFactory(tool)).toContain("stopped safely:")
  const state = await Bun.file(join(root, ".makina/factory/0001-result/state.json")).json()
  expect(state.phase).toBe("stopped")
  expect(await executeFactory(tool)).toContain("completed: plan 0001-result")
})

test("a plugin unload names the interruption and the next plugin instance auto-resumes it", async () => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  api.onDevelop = unloadFixtureRun
  const report = await executeFactory(tool)
  expect(report).toContain("stopped safely:")
  expect(report).toContain("reason: interrupted: plugin unloaded")
  const state = await Bun.file(join(root, ".makina/factory/0001-result/state.json")).json()
  expect(state.stopReason).toBe("interrupted: plugin unloaded")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()

  // The interrupted run is not final: one notice keeps its cause without manual-resume advice.
  const interruption = await api.waitForNoticeContaining(RELOAD_INTERRUPTION)
  expect(String(interruption.description)).toContain("reason: interrupted: plugin unloaded")
  expect(String(interruption.description)).toContain("0/1 task(s) landed")
  expect(String(interruption.description)).toContain("resumes the run automatically")
  expect(String(interruption.description)).not.toContain(`resume with /${IMPLEMENT_COMMAND_NAME}`)

  api.onDevelop = undefined
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  await command(api)
  const resumed = await resumedOutcome(interruptedOutcome)
  expect(resumed).toBeDefined()
  expect(await resumed).toContain("completed: plan 0001-result")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
  await api.waitForReportContaining("completed: plan 0001-result")
  expect(factoryReports(api)).toHaveLength(1)
  expect(factoryReports(api)[0]).toContain("completed: plan 0001-result")
  expect(reloadInterruptions(api)).toHaveLength(1)
})

test("a successor waits for an unloaded predecessor still draining here, then resumes the run", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  // Stand in for the predecessor: its run is aborted for the unload but has not settled yet.
  const draining = Promise.withResolvers<string>()
  const predecessor = new AbortController()
  const planKey = backgroundRunKey(root, RESULT_SLUG)
  trackBackgroundRun({ root, slug: RESULT_SLUG }, predecessor, draining.promise, { owner: {} })
  abortBackgroundRun(planKey)
  await command(api)
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  // Abandoning here would leave the marker for a reload that may never come.
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(resumeNotice(api)).toBeUndefined()
  draining.resolve("stopped")
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) === undefined)).toBe(true)
  expect(await eventually(() => backgroundRunOutcome(planKey) !== draining.promise)).toBe(true)
})

test("an unload during auto-resume admission keeps the marker for the next plugin instance", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  // The resuming instance unloads while its preflight is in flight, so admission sees the unload.
  api.onPreflight = async () => {
    const unload = await latestInstanceUnload
    await unload?.()
  }
  await command(api)
  const admissions = attemptRecordDirectory(root, RESULT_SLUG, "admissions")
  const refusedByUnload = () =>
    existsSync(admissions) &&
    readdirSync(admissions).some(
      (name) =>
        JSON.parse(readFileSync(join(admissions, name), "utf8")).reason ===
        "stopped safely before admission: plugin unloaded",
    )
  expect(await eventually(refusedByUnload)).toBe(true)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(resumeNotice(api)).toBeUndefined()
})

test("a user stop whose concurrent failure mentions an unload is never auto-resumed", async () => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  api.onDevelop = () => requestStop(root, RESULT_SLUG, "dashboard")
  expect(await executeFactory(tool)).toContain("stopped safely:")
  api.onDevelop = undefined
  const statePath = join(root, ".makina/factory/0001-result/state.json")
  const state = await Bun.file(statePath).json()
  expect(state.stopReason).not.toStartWith("interrupted: plugin unloaded")
  state.stopReason = `${state.stopReason}; concurrent failure: role crashed after plugin unloaded`
  await writeFile(statePath, JSON.stringify(state))
  writeAutoResumeMarker(root, RESULT_SLUG, {
    at: Date.now(),
    attempts: 0,
    reason: "plugin unloaded",
  })
  const stoppedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  await command(api)
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) === undefined)).toBe(true)
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(stoppedOutcome)
  expect((await Bun.file(statePath).json()).phase).toBe("stopped")
})

test("an unload notice with activity warnings drops the manual resume and keeps the warnings last", async () => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  api.onDevelop = () => {
    api.failActivity = true
    unloadFixtureRun()
  }
  expect(await executeFactory(tool)).toContain("reason: interrupted: plugin unloaded")
  const interruption = String((await api.waitForNoticeContaining(RELOAD_INTERRUPTION)).description)
  api.failActivity = false
  api.onDevelop = undefined
  const autoResume = "deliver its final report to this conversation."
  const warnings = "\nActivity delivery warning(s): activity delivery unavailable"
  expect(interruption).not.toContain(`resume with /${IMPLEMENT_COMMAND_NAME}`)
  expect(interruption).toContain(`${autoResume}${warnings}`)
  expect(interruption.indexOf(warnings)).toBeGreaterThan(interruption.indexOf(autoResume))
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  // Let the next plugin instance finish the resumed run so no work outlives the test.
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  await command(api)
  expect(await await resumedOutcome(interruptedOutcome)).toContain("completed: plan 0001-result")
})

/** Model-facing frame that opens every informational activity milestone. */
const ACTIVITY_FRAME_PREFIX = "[makina activity"

/** Displayed text that opens a run's host-reload interruption notice. */
const RELOAD_INTERRUPTION = "was interrupted by a host plugin reload"

/** Framed final factory reports delivered to the invoking conversation. */
const factoryReports = (api: CommandSessions) =>
  api.reports.filter((text) => text.includes("Makina factory report for"))

/** Host-reload interruption notices delivered to the invoking conversation. */
const reloadInterruptions = (api: CommandSessions) =>
  api.notices.filter(
    (notice) =>
      notice.sessionID === "parent" && String(notice.description).includes(RELOAD_INTERRUPTION),
  )

/** The unload of the most recently created plugin instance, resolved once its setup returns. */
let latestInstanceUnload: Promise<() => Promise<void>> | undefined

/** Abort the fixture plan's run exactly as its owning plugin instance's unload would. */
function unloadFixtureRun(): void {
  abortBackgroundRun(backgroundRunKey(root, RESULT_SLUG))
}

/** Await the next started outcome for the fixture plan after the given one, within the poll budget. */
async function resumedOutcome(
  previous: Promise<string> | undefined,
): Promise<Promise<string> | undefined> {
  const key = backgroundRunKey(root, RESULT_SLUG)
  const started = () => {
    const candidate = backgroundRunOutcome(key)
    if (candidate && candidate !== previous) {
      return candidate
    }
  }
  await eventually(() => started() !== undefined)
  return started()
}

/** Poll asynchronous plugin setup work until the condition holds or the bounded budget ends. */
function eventually(condition: () => boolean): Promise<boolean> {
  return pollUntil(condition, { attempts: AUTO_RESUME_POLLS, intervalMs: AUTO_RESUME_POLL_MS })
}

/** Leave one saved run interrupted by a plugin unload with its auto-resume marker. */
async function interruptedRun(api: CommandSessions): Promise<void> {
  const { tool } = await command(api)
  api.onDevelop = unloadFixtureRun
  const report = await executeFactory(tool)
  api.onDevelop = undefined
  if (!report.includes("reason: interrupted: plugin unloaded")) {
    throw new Error(`expected a plugin-unload interruption, got: ${report}`)
  }
  if (!readAutoResumeMarker(root, RESULT_SLUG)) {
    throw new Error("auto-resume marker missing")
  }
}

const resumeNotice = (api: CommandSessions) =>
  api.reports.find((text) => text.includes("did not auto-resume"))

test("a refused auto-resume names its cause to the invoking conversation", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  await command(api, false)
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  // A thrown refusal is labelled like a returned one, never as a failure.
  expect(resumeNotice(api)).toContain(
    "auto-resume refused: orchestrator/developer/reviewer/architect model test/chosen is unavailable",
  )
  expect(resumeNotice(api)).not.toContain("failed: refused")
  expect(resumeNotice(api)).toContain(
    `The saved run is preserved; resume it manually with /${IMPLEMENT_COMMAND_NAME} docs/plans/0001-result.`,
  )
  // A refusal keeps the marker with one reload attempt spent, so a corrected plan resumes.
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toMatchObject({
    attempts: 2,
    reason: "plugin unloaded",
  })
})

test("an auto-resume refused for a defect of the plan is repaired instead of reported as refused", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  await commitBroadTouches()
  api.onRepair = () => requestStop(root, RESULT_SLUG, "dashboard")
  await command(api)
  const notice = await api.waitForNoticeContaining("is repairing the run of docs/plans/0001-result")
  expect(String(notice.description)).toContain("junior-task bounds")
  const report = await api.waitForReportContaining("Automatic repair stopped:")
  expect(report).toContain("refused: pending tasks exceed the junior-task bounds")
  expect(resumeNotice(api)).toBeUndefined()
  // The repair took the resume over, so no marker restarts it on the next load.
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("a refused implementation admission is durably recorded under its plan with the same reason", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  await writeFile(join(root, "stray.txt"), "uncommitted\n")
  await command(api)
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  const directory = attemptRecordDirectory(root, RESULT_SLUG, "admissions")
  const records = readdirSync(directory)
  expect(records).toHaveLength(1)
  const record = JSON.parse(await readFile(join(directory, records[0] ?? ""), "utf8"))
  expect(record).toMatchObject({ phase: "refused" })
  expect(record.reason).toContain("the working tree is not clean")
  expect(resumeNotice(api)).toContain(record.reason)
})

test("a factory-returned auto-resume refusal names its cause once", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  // A dirty tree makes the factory's admission return a refusal rather than throw.
  await writeFile(join(root, "stray.txt"), "uncommitted\n")
  await command(api)
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(resumeNotice(api)).toContain("auto-resume refused: the working tree is not clean")
  expect(resumeNotice(api)).not.toContain("refused: refused")
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  // A refusal keeps the marker with one reload attempt spent, so a corrected plan resumes.
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toMatchObject({
    attempts: 2,
    reason: "plugin unloaded",
  })
})

test("a stop during a resumed run's preflight is reported as the stop, not a refusal", async () => {
  await repository()
  // Once armed, the integration witness hangs in preflight under the resumed run's lock.
  const armed = join(root, ".makina/factory/hang-witness")
  const started = join(root, ".makina/factory/witness-started")
  const planPath = join(root, "docs/plans/0001-result/PLAN.md")
  const hanging = `test ! -e ${armed} || { touch ${started}; sleep 120; }; git diff --check`
  await writeFile(
    planPath,
    (await readFile(planPath, "utf8")).replace(
      /(integration-whitespace|role: architect), command: "git diff --check"/g,
      `$1, command: "${hanging}"`,
    ),
  )
  await gitOk(root, ["commit", "-qam", "chore: hang the armed witness"])
  const api = new CommandSessions()
  await interruptedRun(api)
  await writeFile(armed, "")
  await command(api)
  expect(await eventually(() => existsSync(started))).toBe(true)
  await requestStop(root, RESULT_SLUG, "dashboard")
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(resumeNotice(api)).toContain(
    "auto-resume stopped safely before admission: stop requested from the dashboard",
  )
  expect(resumeNotice(api)).not.toContain("refused")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("an auto-resume whose lock stays held past its budget keeps the marker and tells the conversation", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const release = await acquireLock(root, RESULT_SLUG)
  try {
    await command(api, true, undefined, { setup: { autoResumeLockWait: TINY_LOCK_WAIT } })
    expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
    expect(resumeNotice(api)).toContain("deferred because the run lock is still held")
    // The kept marker means the next reload retries; manual resume is conditional on release.
    expect(resumeNotice(api)).toContain(
      `The saved run and its automatic resume are preserved; the next host reload retries it, or once the lock is released you can resume it manually with /${IMPLEMENT_COMMAND_NAME} docs/plans/0001-result.`,
    )
    expect(resumeNotice(api)).not.toContain("preserved; resume it manually")
    expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
    expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  } finally {
    await release()
  }
})

test("an unload during an auto-resume lock retry delay ends the wait at once and keeps the marker", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const release = await acquireLock(root, RESULT_SLUG)
  try {
    const { dispose } = await command(api, true, undefined, {
      setup: { autoResumeLockWait: LONG_LOCK_WAIT },
    })
    await new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_ENTRY_MS))
    // The unload settles only after the held resume ends, so a delay that ignored
    // the abort would hold it for the whole retry delay and time the test out.
    await dispose()
    expect(resumeNotice(api)).toBeUndefined()
    expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  } finally {
    await release()
  }
})

test("a failed auto-resume names its cause to the invoking conversation", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  // A host catalog outage makes the resumed admission throw a failure, not a refusal.
  await command(api, true, () => Promise.reject(new Error("catalog offline")))
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(resumeNotice(api)).toContain(
    "auto-resume failed: model catalog lookup failed: catalog offline",
  )
  expect(resumeNotice(api)).toContain(`/${IMPLEMENT_COMMAND_NAME} docs/plans/0001-result`)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("an exhausted auto-resume budget notifies the invoking conversation", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  writeAutoResumeMarker(root, RESULT_SLUG, { at: Date.now(), attempts: 3, reason: "test" })
  await command(api)
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(resumeNotice(api)).toContain("auto-resume skipped after 3 host reload attempts")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("a malformed saved checkpoint clears its auto-resume marker instead of retrying forever", async () => {
  await repository()
  const api = new CommandSessions()
  await mkdir(join(root, ".makina/factory", RESULT_SLUG), { recursive: true })
  await writeFile(join(root, ".makina/factory", RESULT_SLUG, "state.json"), "{")
  writeAutoResumeMarker(root, RESULT_SLUG, { at: Date.now(), attempts: 0, reason: "test" })
  await command(api)
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) === undefined)).toBe(true)
  expect(api.children).toEqual([])
})

test("an unreadable saved checkpoint keeps its auto-resume marker and logs its cause", async () => {
  await repository()
  const api = new CommandSessions()
  // A directory where the checkpoint file belongs fails its read with EISDIR, which is not a missing record.
  await mkdir(join(root, ".makina/factory", RESULT_SLUG, "state.json"), { recursive: true })
  writeAutoResumeMarker(root, RESULT_SLUG, { at: Date.now(), attempts: 0, reason: "test" })
  const lines: string[] = []
  await command(api, true, undefined, { setup: { log: (line) => lines.push(line) } })
  expect(
    await eventually(() =>
      lines.some((line) => line.startsWith(`makina auto-resume for ${RESULT_SLUG} failed`)),
    ),
  ).toBe(true)
  expect(lines.find((line) => line.includes("failed"))).toContain("EISDIR")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(api.children).toEqual([])
})

test("a resume held by the run lock logs an unreadable checkpoint's cause and keeps its marker", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const checkpoint = join(root, ".makina/factory", RESULT_SLUG, "state.json")
  // The invoking session lookup runs after the resume read the checkpoint and before the held notice rereads it.
  const lookup = api.get.bind(api)
  let swapped = false
  api.get = async (input, options) => {
    if (!swapped && input.sessionID === "parent") {
      swapped = true
      await rm(checkpoint)
      await mkdir(checkpoint)
    }
    return lookup(input, options)
  }
  const release = await acquireLock(root, RESULT_SLUG)
  const lines: string[] = []
  try {
    await command(api, true, undefined, {
      setup: { autoResumeLockWait: TINY_LOCK_WAIT, log: (line) => lines.push(line) },
    })
    expect(
      await eventually(() =>
        lines.some((line) => line.includes("its checkpoint could not be read")),
      ),
    ).toBe(true)
    const notice = lines.find((line) => line.includes("its checkpoint could not be read")) ?? ""
    expect(notice).toContain("deferred because the run lock is still held")
    expect(notice).toContain("EISDIR")
    expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  } finally {
    await release()
  }
})

test("a host opened in a checkout subdirectory auto-resumes the run saved at the repository root", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  // The invoking conversation lives in that subdirectory, so its location adopts the run.
  api.locate("parent", join(root, "src"))
  await command(api, true, undefined, { directory: join(root, "src") })
  const resumed = await resumedOutcome(interruptedOutcome)
  expect(resumed).toBeDefined()
  expect(await resumed).toContain("completed: plan 0001-result")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("only the invoking conversation's location adopts an interrupted run, not a task worktree's", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  // A worktree location's instance would be evicted once its task lands, unloading the run again.
  const worktree = join(root, ".makina/factory", RESULT_SLUG, "wt/result")
  await mkdir(worktree, { recursive: true })
  await command(api, true, undefined, { directory: worktree })
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(resumeNotice(api)).toBeUndefined()
  await command(api)
  const resumed = await resumedOutcome(interruptedOutcome)
  expect(await resumed).toContain("completed: plan 0001-result")
})

test("a plugin load ignores saved runs that no unload marked for resume", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  clearAutoResumeMarker(root, RESULT_SLUG)
  const lines: string[] = []
  await command(api, true, undefined, { setup: { log: (line) => lines.push(line) } })
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  expect(lines.filter((line) => line.includes("auto-resume"))).toEqual([])
  expect(resumeNotice(api)).toBeUndefined()
})

test("a factory worktree does not adopt an interrupted run whose invoking session cannot be read", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  api.failParentLookup = true
  const worktree = join(root, ".makina/factory", RESULT_SLUG, "wt/result")
  await mkdir(worktree, { recursive: true })
  await command(api, true, undefined, { directory: worktree })
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(resumeNotice(api)).toBeUndefined()
})

test("a subdirectory of the checkout root adopts an interrupted run whose invoking session was deleted and names that loss", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  api.parentDeleted = true
  await command(api, true, undefined, { directory: join(root, "src") })
  // The deleted session is adopted here, then the resumed run's own lookup fails and its notice names the loss.
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(resumeNotice(api)).toContain("Session.NotFoundError: parent")
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
})

test("a subdirectory of the checkout root does not adopt an interrupted run when the invoking session lookup fails for another reason", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  api.failParentLookup = true
  const lines: string[] = []
  await command(api, true, undefined, {
    directory: join(root, "src"),
    setup: { log: (line) => lines.push(line) },
  })
  const failure = `makina auto-resume for ${RESULT_SLUG} failed`
  expect(await eventually(() => lines.some((line) => line.startsWith(failure)))).toBe(true)
  expect(lines.find((line) => line.startsWith(failure))).toContain(
    "host session lookup unavailable",
  )
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  // A lookup failure is not a deleted session: the subdirectory instance leaves the run and its marker alone.
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(resumeNotice(api)).toBeUndefined()
})

/** Reload the plugin, let it auto-resume the run, and return that run's report and the next marker count. */
async function reloadInterruptedAgain(
  api: CommandSessions,
): Promise<{ report: string | undefined; attempts: number | undefined }> {
  const previous = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  await command(api)
  const report = await await resumedOutcome(previous)
  return { report, attempts: readAutoResumeMarker(root, RESULT_SLUG)?.attempts }
}

/** Unload two auto-resumed runs in turn, leaving the reload budget one attempt short of spent. */
async function spendAllButOneReload(api: CommandSessions): Promise<void> {
  await interruptedRun(api)
  // Each resumed run is unloaded again; the factory clears the marker on admission every time.
  api.onDevelop = unloadFixtureRun
  const second = await reloadInterruptedAgain(api)
  if (
    !second.report?.includes("reason: interrupted: plugin unloaded") ||
    second.attempts !== MAX_AUTO_RESUME_ATTEMPTS - 1
  ) {
    throw new Error(`expected a second unload interruption, got: ${JSON.stringify(second)}`)
  }
}

test("a run interrupted by every host reload delivers one final report once the attempt budget is spent", async () => {
  await repository()
  const api = new CommandSessions()
  await spendAllButOneReload(api)
  const third = await reloadInterruptedAgain(api)
  api.onDevelop = undefined
  expect(third.report).toContain("reason: interrupted: plugin unloaded")
  // The delivered final report carries the manual resume, so no skipped notice follows it.
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) === undefined)).toBe(true)
  expect(factoryReports(api)).toHaveLength(1)
  expect(factoryReports(api)[0]).toContain(`resume with /${IMPLEMENT_COMMAND_NAME} ${RESULT_SLUG}`)
  const exhausted = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  await command(api)
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  expect(resumeNotice(api)).toBeUndefined()
  expect(api.reports.filter((text) => text.includes("[makina final report"))).toHaveLength(1)
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(exhausted)
})

test("a failed final report after the last reload keeps the marker so the next instance reports the skip", async () => {
  await repository()
  const api = new CommandSessions()
  await spendAllButOneReload(api)
  // The host is unloading, so the exhausted run's final report cannot be admitted.
  api.onDevelop = () => {
    api.failAdmission = true
    unloadFixtureRun()
  }
  const third = await reloadInterruptedAgain(api)
  api.onDevelop = undefined
  expect(third.report).toContain("reason: interrupted: plugin unloaded")
  expect(await eventually(() => factoryReports(api).length === 1)).toBe(true)
  expect(readAutoResumeMarker(root, RESULT_SLUG)?.attempts).toBe(MAX_AUTO_RESUME_ATTEMPTS)
  api.failAdmission = false
  const exhausted = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  await command(api)
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(resumeNotice(api)).toContain(
    `auto-resume skipped after ${MAX_AUTO_RESUME_ATTEMPTS} host reload attempts`,
  )
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(exhausted)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("auto-resume waits for a predecessor's run lock and starts once it is released", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const release = await acquireLock(root, RESULT_SLUG)
  let released = false
  try {
    await command(api)
    await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
    expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
    expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
    await release()
    released = true
    const resumed = await resumedOutcome(interruptedOutcome)
    expect(resumed).toBeDefined()
    expect(await resumed).toContain("completed: plan 0001-result")
    expect(resumeNotice(api)).toBeUndefined()
  } finally {
    if (!released) {
      await release()
    }
  }
})

test("a stop requested while the unloaded predecessor drains cancels its auto-resume", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const children = api.children.length
  // The predecessor still holds its live lock while unwinding, so the stop is accepted.
  const release = await acquireLock(root, RESULT_SLUG)
  let released = false
  try {
    await command(api)
    await requestStop(root, RESULT_SLUG, "dashboard")
    await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
    expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
    await release()
    released = true
    expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
    expect(resumeNotice(api)).toContain(
      "auto-resume skipped because a stop was requested while the unloaded run was stopping",
    )
    expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
    expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
    const state = await Bun.file(join(root, ".makina/factory", RESULT_SLUG, "state.json")).json()
    expect(state.phase).toBe("stopped")
    expect(api.children).toHaveLength(children)
  } finally {
    if (!released) {
      await release()
    }
  }
})

test("auto-resume retries a stale lock whose owner is unreadable instead of clearing the marker", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const lock = join(root, ".makina/factory", RESULT_SLUG, "run.lock")
  await writeFile(lock, "not a lock owner")
  const stale = new Date(Date.now() - LOCK_STALE_MS - STALE_LOCK_MARGIN_MS)
  await utimes(lock, stale, stale)
  await command(api)
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  // An indeterminate owner is a held lock: the marker survives and nothing reports failure.
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(resumeNotice(api)).toBeUndefined()
  await rm(lock)
  const resumed = await resumedOutcome(interruptedOutcome)
  expect(resumed).toBeDefined()
  expect(await resumed).toContain("completed: plan 0001-result")
  expect(resumeNotice(api)).toBeUndefined()
})

test("auto-resume judges the checkpoint only after a still-running predecessor releases its lock", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const statePath = join(root, ".makina/factory", RESULT_SLUG, "state.json")
  const stopped = await readFile(statePath, "utf8")
  // The predecessor still holds its lock and has not yet saved its stopped checkpoint.
  const running = JSON.parse(stopped) as Record<string, unknown>
  running.phase = "running"
  // JSON.stringify drops the undefined reason, as an unstopped checkpoint has none.
  running.stopReason = undefined
  await writeFile(statePath, JSON.stringify(running))
  const release = await acquireLock(root, RESULT_SLUG)
  let released = false
  try {
    await command(api)
    await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
    expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
    expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
    // The predecessor finishes unwinding: it saves the stopped checkpoint, then releases.
    await writeFile(statePath, stopped)
    await release()
    released = true
    const resumed = await resumedOutcome(interruptedOutcome)
    expect(resumed).toBeDefined()
    expect(await resumed).toContain("completed: plan 0001-result")
    expect(resumeNotice(api)).toBeUndefined()
  } finally {
    if (!released) {
      await release()
    }
  }
})

test("unload keeps the worker raw-shell restriction until its aborted run has drained", async () => {
  await repository()
  const api = new CommandSessions()
  const plugin = await command(api)
  const worker = "restricted-worker"
  let disposing: Promise<void> | undefined
  let releaseRole = (): void => undefined
  const roleHeld = new Promise<void>((resolve) => {
    releaseRole = resolve
  })
  api.onDevelop = () => {
    api.onDevelop = undefined
    bindVerification(worker, root, [], false)
    // Role cleanup cannot confirm its interrupts, so the aborted run stays unsettled.
    api.heldInterrupts = roleHeld
    disposing = plugin.dispose()
  }
  try {
    const started = await plugin.tool.execute({ plan: "1" }, {
      [SESSION_ID_FIELD]: "parent",
      signal: new AbortController().signal,
      progress: () => Promise.resolve(),
    } as unknown as ToolContext)
    expect(String(started.content)).toStartWith("Makina implementation started")
    const outcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
    if (!outcome) {
      throw new Error("background factory outcome is missing")
    }
    let settled = false
    const settle = (): void => {
      settled = true
    }
    outcome.then(settle, settle)
    expect(await eventually(() => disposing !== undefined)).toBe(true)
    // The aborted run cannot settle while its role interrupts are held, so unload is draining.
    await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
    expect(settled).toBe(false)
    await expect(plugin.shell(worker, "echo unrestricted")).rejects.toThrow(
      "factory workers cannot run raw shell; use makina_verify for an approved lightweight check",
    )
    releaseRole()
    await disposing
    expect(settled).toBe(true)
    // Only after the drain are the session hooks, and so the wrapper, released.
    expect((await plugin.shell(worker, "echo unrestricted")).content).toBe("unrestricted\n")
  } finally {
    releaseRole()
    clearVerification(worker)
  }
})

test("the implementation tool refuses an in-repository directory that is not a published plan", async () => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  await cp(join(root, "docs/plans/0001-result"), join(root, "drafts/0001-result"), {
    recursive: true,
  })
  await cp(join(root, "docs/plans/0001-result"), join(root, "docs/plans/odd plan"), {
    recursive: true,
  })
  await commitAll(root, "chore: unpublished copies")
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const refusal =
    "Makina factory refused to start: implementation requires the published plan under docs/plans"
  const reports = await Promise.all(
    ["drafts/0001-result", "docs/plans/odd plan"].map((plan) =>
      executeFactory(tool, { input: { plan } }),
    ),
  )
  expect(reports).toEqual([refusal, refusal])
  expect(await admissionTrace(api)).toEqual(notAdmitted(before))
})

test("a symlinked published plan entry is not refused as unpublished", async () => {
  await repository()
  const published = join(root, "docs/plans/0001-result")
  await cp(published, join(root, "store/0001-result"), { recursive: true })
  await rm(published, { recursive: true })
  await symlink("../../store/0001-result", published)
  await commitAll(root, "chore: link the published plan")
  const api = new CommandSessions()
  const { tool } = await command(api)
  expect(await executeFactory(tool)).not.toContain("requires the published plan")
})

test("another plugin instance's unload leaves this instance's background run running", async () => {
  await repository()
  const api = new CommandSessions()
  const other = await command(api)
  // Set up last, so the role task tool the fake sessions call belongs to this instance.
  const { tool } = await command(api)
  let unloadingOther: Promise<void> | undefined
  api.onDevelop = () => {
    unloadingOther = other.dispose()
  }
  expect(await executeFactory(tool)).toContain("completed: plan 0001-result")
  expect(unloadingOther).toBeDefined()
  await unloadingOther
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
  const state = await Bun.file(join(root, ".makina/factory/0001-result/state.json")).json()
  expect(state.phase).toBe("landed")
})

test("an unloaded plugin abandons a pending lock wait and keeps the marker", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const release = await acquireLock(root, RESULT_SLUG)
  try {
    const { dispose } = await command(api)
    await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
    await dispose()
  } finally {
    await release()
  }
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  // Any resumed start would replace the interrupted run as the plan's recorded outcome.
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(resumeNotice(api)).toBeUndefined()
})

test("a model catalog outage refuses the run without claiming the model is unavailable", async () => {
  await repository()
  const api = new CommandSessions()
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const { tool } = await command(api, true, () => Promise.reject(new Error("catalog offline")))
  const report = await executeFactory(tool)
  expect(report).toContain("model catalog lookup failed: catalog offline")
  expect(report).not.toContain("is unavailable")
  expect(api.children).toEqual([])
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
})

test("the verified final report is delivered as a framed message after the run settles", async () => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  expect(await executeFactory(tool)).toContain("completed: plan 0001-result")
  const report = await api.waitForReport()
  expect(report).toContain("[makina final report")
  expect(report).toContain("completed: plan 0001-result")
})

test("a refusal the factory returns reads like a thrown start refusal", async () => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  // A dirty tree makes the factory's structural precheck return a refusal rather than throw.
  await writeFile(join(root, "stray.txt"), "uncommitted\n")
  const report = await executeFactory(tool)
  expect(report).toStartWith("Makina factory refused to start: the working tree is not clean")
  expect(report).not.toContain("refused: ")
  expect(report).not.toContain("Makina factory report for")
  expect(api.children).toEqual([])
})

test("an existing run lock refuses a second tool execution without disturbing its owner", async () => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  const release = await acquireLock(root, "0001-result")
  try {
    expect(await executeFactory(tool)).toContain("Makina factory refused to start:")
    expect(api.children).toEqual([])
    expect(await Bun.file(join(root, ".makina/factory/0001-result/run.lock")).exists()).toBe(true)
  } finally {
    await release()
  }
})

/** Catalog that calls `onCall` once, then hangs until the host request signal aborts. */
function hangingCatalog(onCall: () => void): () => Promise<unknown> {
  let called = false
  return ((_input: unknown, options?: { signal?: AbortSignal }) => {
    if (!called) {
      called = true
      onCall()
    }
    const signal = options?.signal
    return new Promise((_resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason)
      }
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  }) as () => Promise<unknown>
}

/** Configure a role model so the witness preflight itself queries the host catalog. */
async function configureRoleModel(): Promise<void> {
  const path = join(root, ".makina/factory.toml")
  await writeFile(path, `${await Bun.file(path).text()}[models]\norchestrator = "test/chosen"\n`)
}

/** Observable admission side effects: role sessions, lock, checkpoint, tracked run and HEAD. */
async function admissionTrace(api: CommandSessions): Promise<Record<string, unknown>> {
  const runDirectory = join(root, ".makina/factory", RESULT_SLUG)
  return {
    children: api.children.length,
    lock: await Bun.file(join(runDirectory, "run.lock")).exists(),
    checkpoint: await Bun.file(join(runDirectory, "state.json")).exists(),
    tracked: backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG)) !== undefined,
    head: await gitOk(root, ["rev-parse", "HEAD"]),
  }
}

/** The trace of a repository where no run was admitted. */
const notAdmitted = (head: string) => ({
  children: 0,
  lock: false,
  checkpoint: false,
  tracked: false,
  head,
})

test("a tool-call interruption during preflight refuses and cancels the pending preflight", async () => {
  await repository()
  await configureRoleModel()
  const api = new CommandSessions()
  const controller = new AbortController()
  const { tool } = await command(
    api,
    true,
    hangingCatalog(() => controller.abort()),
  )
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const report = await executeFactory(tool, { signal: controller.signal })
  expect(report).toBe(
    "Makina factory report for docs/plans/0001-result:\n\nstopped safely before starting: implementation was interrupted",
  )
  expect(await admissionTrace(api)).toEqual(notAdmitted(before))
})

test("a plugin unload during preflight aborts the pending admission and refuses new starts", async () => {
  await repository()
  await configureRoleModel()
  const api = new CommandSessions()
  let disposing: Promise<void> | undefined
  const plugin = await command(
    api,
    true,
    hangingCatalog(() => {
      disposing = plugin.dispose()
    }),
  )
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const report = await executeFactory(plugin.tool)
  expect(report).toBe("Makina factory refused to start: plugin is unloading")
  await disposing
  expect(await admissionTrace(api)).toEqual(notAdmitted(before))
  expect(await executeFactory(plugin.tool)).toBe(
    "Makina factory refused to start: plugin is unloading",
  )
  expect(await admissionTrace(api)).toEqual(notAdmitted(before))
})

/** Sessions whose first role-model announcement, sent once preflight admitted the run, calls a hook. */
class AnnouncingSessions extends CommandSessions {
  onModelsAnnounced?: () => void

  override synthetic(input: Record<string, unknown>): Promise<unknown> {
    const announced = this.onModelsAnnounced
    if (announced && String(input.description).startsWith("Models:")) {
      this.onModelsAnnounced = undefined
      announced()
    }
    return super.synthetic(input)
  }
}

test("an unload right after admission returns the run's own stop report, not a refusal", async () => {
  await repository()
  const api = new AnnouncingSessions()
  let disposing: Promise<void> | undefined
  const plugin = await command(api)
  api.onModelsAnnounced = () => {
    disposing = plugin.dispose()
  }
  const report = await executeFactory(plugin.tool)
  expect(report).toBe(
    "Makina factory report for docs/plans/0001-result:\n\nstopped safely before starting: interrupted: plugin unloaded",
  )
  expect(disposing).toBeDefined()
  await disposing
  // The admitted run was aborted for the unload, so it leaves a marker and releases its lock.
  expect(readAutoResumeMarker(root, RESULT_SLUG)?.attempts).toBe(1)
  const runDirectory = join(root, ".makina/factory", RESULT_SLUG)
  expect(await Bun.file(join(runDirectory, "run.lock")).exists()).toBe(false)
  // It stopped before saving a checkpoint, so the next instance has nothing to resume.
  expect(await Bun.file(join(runDirectory, "state.json")).exists()).toBe(false)
  const next = await command(api)
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) === undefined)).toBe(true)
  expect(resumeNotice(api)).toBeUndefined()
  expect(await executeFactory(next.tool)).toContain("completed: plan 0001-result")
})

test("an unload during auto-resume admission keeps the marker without starting the run", async () => {
  await repository()
  const api = new CommandSessions()
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const children = api.children.length
  let disposing: Promise<void> | undefined
  const plugin = await command(
    api,
    true,
    hangingCatalog(() => {
      disposing = plugin.dispose()
    }),
  )
  expect(await eventually(() => disposing !== undefined)).toBe(true)
  await disposing
  expect(api.children).toHaveLength(children)
  // Any resumed start would replace the interrupted run as the plan's recorded outcome.
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  expect(await Bun.file(join(root, ".makina/factory", RESULT_SLUG, "run.lock")).exists()).toBe(
    false,
  )
  expect(readAutoResumeMarker(root, RESULT_SLUG)?.attempts).toBe(1)
  expect(resumeNotice(api)).toBeUndefined()
})

/**
 * Auto-resume an interrupted run whose admission the plugin's unload overtakes,
 * returning once that unload has drained (and so forgotten) the resumed run.
 */
async function unloadDuringResumedAdmission(
  api: AnnouncingSessions,
  beforeUnload: () => void = () => undefined,
): Promise<void> {
  await interruptedRun(api)
  let plugin: Awaited<ReturnType<typeof command>> | undefined
  let disposing: Promise<void> | undefined
  // The resumed run announces its models once admitted, before startFactory returns.
  api.onModelsAnnounced = () => {
    beforeUnload()
    disposing = plugin?.dispose()
  }
  plugin = await command(api)
  if (!(await eventually(() => disposing !== undefined))) {
    throw new Error("the resumed run never announced its models")
  }
  await disposing
}

test("a resumed run admitted while the plugin unloads tells the conversation it will resume", async () => {
  await repository()
  const api = new AnnouncingSessions()
  await unloadDuringResumedAdmission(api)
  // The first interruption plus the overtaken admission's own notice.
  expect(await eventually(() => reloadInterruptions(api).length === 2)).toBe(true)
  expect(String(reloadInterruptions(api)[1]?.description)).toContain(
    "stopped safely before starting: interrupted: plugin unloaded",
  )
  expect(factoryReports(api)).toEqual([])
  expect(readAutoResumeMarker(root, RESULT_SLUG)?.attempts).toBe(2)
  // Let the next plugin instance finish the resumed run so no work outlives the test.
  await command(api)
  const finished = await resumedOutcome(undefined)
  expect(await finished).toContain("completed: plan 0001-result")
})

test("a resumed run admitted while the plugin unloads reports finally when it cannot resume", async () => {
  await repository()
  const api = new AnnouncingSessions()
  // A stop that leaves no resumable checkpoint (here: none at all) gets its final report.
  const statePath = join(root, ".makina/factory", RESULT_SLUG, "state.json")
  await unloadDuringResumedAdmission(api, () => rmSync(statePath, { force: true }))
  expect(await eventually(() => factoryReports(api).length === 1)).toBe(true)
  expect(factoryReports(api)[0]).toContain("stopped safely before starting")
  expect(reloadInterruptions(api)).toHaveLength(1)
  // The next instance finds nothing to resume and drops the marker without a notice.
  await command(api)
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) === undefined)).toBe(true)
  expect(resumeNotice(api)).toBeUndefined()
})

test("the implementation command refuses an unknown plan before admitting a model turn", async () => {
  await repository()
  const api = new CommandSessions()
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME} 99` },
    delivery: "steer",
  } as never)
  expect(api.parentPrompts).toEqual([])
  expect(api.lastNotice()).toContain("Makina implementation refused:")
  expect(api.children).toEqual([])
})

test("the implementation command refuses an invalid config or plan before admitting a model turn", async () => {
  await repository()
  const api = new CommandSessions()
  const { command: implement } = await command(api)
  const run = () =>
    implement.execute({
      [SESSION_ID_FIELD]: "parent",
      prompt: { text: `/${IMPLEMENT_COMMAND_NAME} 1` },
      delivery: "steer",
    } as never)
  const configPath = join(root, ".makina/factory.toml")
  const config = await readFile(configPath, "utf8")
  await writeFile(configPath, "concurrency = = 2\n")
  await run()
  expect(api.lastNotice()).toContain("Makina implementation refused:")
  expect(api.lastNotice()).toContain("is not valid TOML")
  await writeFile(configPath, config)
  // A published plan whose only task packet lost its frontmatter cannot be loaded.
  await writeFile(join(root, "docs/plans/0001-result/tasks/0101-result.md"), "# no frontmatter\n")
  await run()
  expect(api.lastNotice()).toContain("Makina implementation refused:")
  expect(api.lastNotice()).toContain("missing YAML frontmatter")
  expect(api.notices).toHaveLength(2)
  expect(api.parentPrompts).toEqual([])
  expect(api.children).toEqual([])
})

test("the implementation command refuses an existing unpublished directory before admitting a model turn", async () => {
  await repository()
  await cp(join(root, "docs/plans/0001-result"), join(root, "drafts/0001-result"), {
    recursive: true,
  })
  const api = new CommandSessions()
  const { command: implement } = await command(api)
  const plans = ["src", "drafts/0001-result"]
  await Promise.all(
    plans.map((plan) =>
      implement.execute({
        [SESSION_ID_FIELD]: "parent",
        prompt: { text: `/${IMPLEMENT_COMMAND_NAME} ${plan}` },
        delivery: "steer",
      } as never),
    ),
  )
  const refusal =
    "Makina implementation refused: implementation requires the published plan under docs/plans"
  expect(api.notices.map((notice) => notice.description)).toEqual(plans.map(() => refusal))
  expect(api.parentPrompts).toEqual([])
  expect(api.children).toEqual([])
})

test("the implementation command refuses a session outside Git before admitting a model turn", async () => {
  await repository()
  const outside = await scratch()
  const api = new CommandSessions()
  api.locate("parent", outside)
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME} 1` },
    delivery: "steer",
  } as never)
  // The not-a-git-repository refusal is a non-resuming notice: no prompt reaches the model.
  expect(api.parentPrompts).toEqual([])
  expect(api.lastNotice()).toBe(`Makina implementation refused: ${outside} is not a git repository`)
  expect(api.notices.at(-1)).toMatchObject({ resume: false, delivery: "steer" })
  expect(api.children).toEqual([])
})

/** Run one registered command by name as the parent conversation. */
async function runCommand(
  commands: ReadonlyMap<string, { execute: (input: never) => Promise<void> }>,
  name: string,
  prompt: Record<string, unknown>,
): Promise<void> {
  const definition = commands.get(name)
  if (!definition) {
    throw new Error(`${name} is not registered`)
  }
  await definition.execute({ [SESSION_ID_FIELD]: "parent", prompt, delivery: "steer" } as never)
}

test("bare command names report usage instead of admitting their name as an argument", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    const api = new CommandSessions()
    const { commands, dispose } = await command(api)
    try {
      await runCommand(commands, IMPLEMENT_COMMAND_NAME, { text: `/${IMPLEMENT_COMMAND_NAME}` })
      expect(api.lastNotice()).toContain(`Usage: /${IMPLEMENT_COMMAND_NAME} <plan-dir>`)
      await runCommand(commands, PLAN_COMMAND_NAME, { text: `/${PLAN_COMMAND_NAME} ` })
      expect(api.lastNotice()).toContain(`Usage: /${PLAN_COMMAND_NAME} <objective>`)
      await runCommand(commands, APPROVE_COMMAND_NAME, { text: `/${APPROVE_COMMAND_NAME}` })
      // A selection refusal is reported directly; nothing was admitted, so nothing "started".
      expect(api.lastNotice()).toBe(
        "Makina plan approval failed: select one planning branch: none available",
      )
      expect(
        api.notices.some((notice) => String(notice.description).includes("approval started")),
      ).toBe(false)
      // Usage and refusals are non-resuming notices: no model turn was admitted at all.
      expect(api.parentPrompts).toEqual([])
      expect(api.notices.every((notice) => notice.resume === false)).toBe(true)
      expect(api.children).toEqual([])
    } finally {
      await dispose()
    }
  })
})

/** Slug of the planning batch a background approval test reviews and approves. */
const APPROVAL_SLUG = "result-copy"

/**
 * Author one reviewed planning branch holding a copy of the fixture plan, as the
 * planning workflow leaves it once independent review marks its commit ready.
 */
async function reviewedPlanningBranch(): Promise<void> {
  const record = await createPlanningBranch(root, APPROVAL_SLUG, "main", [
    { slug: APPROVAL_SLUG, objective: "Copy the result module", dependsOn: [] },
  ])
  const [brief] = record.plans
  const source = join(root, "docs/plans/0001-result")
  const target = join(record.directory, "docs/plans", brief.slug)
  await cp(source, target, { recursive: true })
  const plan = join(target, "PLAN.md")
  await writeFile(
    plan,
    (await readFile(plan, "utf8")).replace("status: todo\n", `status: todo\n${READY_PREFLIGHT}`),
  )
  await writeFile(join(target, "ARCHITECTURE.md"), READY_ARCHITECTURE)
  const task = join(target, "tasks/0101-result.md")
  await writeFile(
    task,
    (await readFile(task, "utf8")).replace(
      'workstream: "0001"',
      `workstream: "${brief.slug.slice(0, PLAN_NUMBER_LENGTH)}"`,
    ),
  )
  await gitOk(record.directory, ["add", "docs/plans"])
  await gitOk(record.directory, ["commit", "-qm", "docs(plans): author result copy"])
  await savePlanningRecord({ ...record, readyOid: await revParse(record.directory, "HEAD") })
}

test("a plugin unload cancels a background plan approval before anything lands", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    const base = await revParse(root, "HEAD")
    const api = new CommandSessions()
    let unloading: Promise<void> | undefined
    let disposeInstance: (() => Promise<void>) | undefined
    const { commands, dispose } = await command(api, true, undefined, {
      setup: {
        log: (message: string) => {
          // The host unloads the plugin once the first approval proof starts.
          if (message.startsWith("approval proof 1/1")) {
            unloading ??= disposeInstance?.()
          }
        },
      },
    })
    disposeInstance = dispose
    const failure = "Makina plan approval failed: plugin unloaded"
    const descriptions = () => api.notices.map((notice) => String(notice.description))
    await runCommand(commands, APPROVE_COMMAND_NAME, {
      text: `/${APPROVE_COMMAND_NAME} plans/${APPROVAL_SLUG}`,
    })
    expect(await eventually(() => unloading !== undefined)).toBe(true)
    await unloading
    // The unload waited for the held approval, whose failure report was already delivered.
    const started = descriptions().findIndex((text) => text.includes("approval started"))
    expect(started).toBeGreaterThanOrEqual(0)
    expect(descriptions().indexOf(failure)).toBeGreaterThan(started)
    expect(descriptions().some((text) => text.includes("squash-merged"))).toBe(false)
    expect(await revParse(root, "HEAD")).toBe(base)
    expect((await listPlanningRecords(root))[0].approvedOid).toBeUndefined()
    expect(await liveApprovals(root)).toEqual([])
    expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain("approval")
    // A later command against the unloaded instance is refused before anything starts.
    const before = api.notices.length
    await runCommand(commands, APPROVE_COMMAND_NAME, {
      text: `/${APPROVE_COMMAND_NAME} plans/${APPROVAL_SLUG}`,
    })
    expect(descriptions().slice(before)).toEqual([failure])
    expect(await revParse(root, "HEAD")).toBe(base)
  })
})

/** Records the approval locks present at the instant the "started" notice reaches the host. */
class LockSnapshotSessions extends CommandSessions {
  /** Lock files seen when the started notice was delivered; undefined until then. */
  locksAtStart?: string[]

  private readonly controlDir: string

  constructor(controlDir: string) {
    super()
    this.controlDir = controlDir
  }

  override synthetic(input: Record<string, unknown>): Promise<unknown> {
    if (this.locksAtStart === undefined && String(input.text).includes("approval started")) {
      // Synchronous, so the approval cannot register or dispose between the notice and the read.
      let choice: string[]
      if (existsSync(this.controlDir)) {
        choice = readdirSync(this.controlDir).filter((name) => name.endsWith(".lock"))
      } else {
        choice = []
      }
      this.locksAtStart = choice
    }
    return super.synthetic(input)
  }
}

test("an approval is registered with the kill switch before its started notice is sent", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    const api = new LockSnapshotSessions(approvalControlDir(await repositoryIdentity(root)))
    const logs: string[] = []
    const { commands, dispose } = await command(api, true, undefined, {
      setup: { log: (message: string) => logs.push(message) },
    })
    try {
      await runCommand(commands, APPROVE_COMMAND_NAME, {
        text: `/${APPROVE_COMMAND_NAME} plans/${APPROVAL_SLUG}`,
      })
      // A /makina-stop prompted by the notice therefore always finds the approval.
      expect(api.locksAtStart).toHaveLength(1)
      expect(
        await eventually(() => logs.some((line) => line.startsWith("plan approval finished:"))),
      ).toBe(true)
      // The control was disposed before the outcome was logged.
      expect(await liveApprovals(root)).toEqual([])
    } finally {
      await dispose()
    }
  })
})

test("a failed approval cleanup step is logged without replacing the approval outcome", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    const controlDir = approvalControlDir(await repositoryIdentity(root))
    const api = new CommandSessions()
    const logs: string[] = []
    let blocked = false
    const { commands, dispose } = await command(api, true, undefined, {
      setup: {
        log: (message: string) => {
          logs.push(message)
          // Replace the live lock with a non-empty directory, so its removal fails.
          if (!blocked && message.startsWith("approval proof 1/1")) {
            blocked = true
            const [lock] = readdirSync(controlDir).filter((name) => name.endsWith(".lock"))
            const lockPath = join(controlDir, lock)
            rmSync(lockPath)
            mkdirSync(lockPath)
            writeFileSync(join(lockPath, "keep"), "")
          }
        },
      },
    })
    try {
      await runCommand(commands, APPROVE_COMMAND_NAME, {
        text: `/${APPROVE_COMMAND_NAME} plans/${APPROVAL_SLUG}`,
      })
      expect(await eventually(() => logs.some((line) => line.startsWith("plan approval ")))).toBe(
        true,
      )
      expect(blocked).toBe(true)
      const cleanup = logs.filter((line) => line.startsWith("plan approval cleanup failed"))
      expect(cleanup).toHaveLength(1)
      expect(cleanup[0]).toStartWith("plan approval cleanup failed (remove approval lock): ")
      // The approval's own outcome is still the reported result, not the cleanup failure.
      expect(
        await eventually(() => logs.some((line) => line.startsWith("plan approval finished:"))),
      ).toBe(true)
      expect(logs.some((line) => line.startsWith("plan approval failed"))).toBe(false)
      expect(
        api.notices.some((notice) => String(notice.description).includes("squash-merged")),
      ).toBe(true)
    } finally {
      await dispose()
    }
  })
})

test("a legacy approval with no staged drafts reports failure, never a finished approval", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async (stateHome) => {
    await withEnv({ [MAKINA_DRAFTS_DIR_KEY]: join(stateHome, "drafts") }, async () => {
      const api = new CommandSessions()
      const logs: string[] = []
      const { commands, dispose } = await command(api, true, undefined, {
        setup: { log: (message: string) => logs.push(message) },
      })
      try {
        await runCommand(commands, APPROVE_COMMAND_NAME, {
          text: `/${APPROVE_COMMAND_NAME} legacy/9999`,
        })
        const failure = await api.waitForNoticeContaining("Makina plan approval failed")
        expect(String(failure.description)).toStartWith(
          "Makina plan approval failed: nothing to approve",
        )
        expect(
          logs.some((line) => line.startsWith("plan approval failed: nothing to approve")),
        ).toBe(true)
        expect(logs.some((line) => line.startsWith("plan approval finished:"))).toBe(false)
      } finally {
        await dispose()
      }
    })
  })
})

test("a legacy approval selection refusal is reported before anything starts or is staged", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async (stateHome) => {
    const drafts = join(stateHome, "drafts")
    await withEnv({ [MAKINA_DRAFTS_DIR_KEY]: drafts }, async () => {
      const api = new CommandSessions()
      const { commands, dispose } = await command(api)
      try {
        await runCommand(commands, APPROVE_COMMAND_NAME, {
          text: `/${APPROVE_COMMAND_NAME} legacy/`,
        })
        // The refusal is already posted when the command returns: nothing was admitted.
        expect(api.lastNotice()).toStartWith("Makina plan approval failed: nothing to approve")
        expect(
          api.notices.some((notice) => String(notice.description).includes("approval started")),
        ).toBe(false)
        // Read-only pre-selection names the staging area but never creates it.
        expect(await pathPresent(drafts)).toBe(false)
        expect(api.parentPrompts).toEqual([])
        expect(api.children).toEqual([])
      } finally {
        await dispose()
      }
    })
  })
})

/** Whether a plugin instance holds the planning owner registration for `sessionId`. */
function planningOwnerRegistered(sessionId: string): boolean {
  const registry = (globalThis as Record<symbol, { owners: Map<string, unknown> } | undefined>)[
    PLANNING_REGISTRY_KEY
  ]
  return registry?.owners.has(sessionId) ?? false
}

test("a plan command refused outside Git registers no request", async () => {
  await repository()
  const outside = await scratch()
  const api = new CommandSessions()
  api.locate("parent", outside)
  const { commands, dispose } = await command(api)
  try {
    await runCommand(commands, PLAN_COMMAND_NAME, {
      text: `/${PLAN_COMMAND_NAME} add math`,
      files: [{ uri: "file:///source/goal.md" }],
    })
    expect(api.lastNotice()).toContain("Makina plan authoring failed:")
    expect(planningOwnerRegistered("parent")).toBe(false)
    expect(api.parentPrompts).toEqual([])
  } finally {
    await dispose()
  }
})

test("a plan command whose admission fails after begin releases its attachments and owner registration", async () => {
  await repository()
  const api = new CommandSessions()
  const { commands, dispose } = await command(api)
  try {
    api.failAdmission = true
    await runCommand(commands, PLAN_COMMAND_NAME, {
      text: `/${PLAN_COMMAND_NAME} add math`,
      files: [{ uri: "file:///source/goal.md" }],
    })
    expect(api.lastNotice()).toContain("Makina plan authoring failed: prompt admission unavailable")
    expect(planningOwnerRegistered("parent")).toBe(false)
  } finally {
    await dispose()
  }
})

test("a later plan command refused before begin keeps an admitted request's attachments and owner", async () => {
  await repository()
  const api = new CommandSessions()
  const { commands, tools, dispose } = await command(api)
  const plan = tools.get("plan")
  if (!plan) {
    throw new Error("planning tool missing")
  }
  const goal = { uri: "file:///source/goal.md" }
  try {
    await runCommand(commands, PLAN_COMMAND_NAME, {
      text: `/${PLAN_COMMAND_NAME} add math`,
      files: [goal],
    })
    expect(api.parentPrompts).toHaveLength(1)
    api.failParentLookup = true
    await runCommand(commands, PLAN_COMMAND_NAME, { text: `/${PLAN_COMMAND_NAME} add more math` })
    expect(api.lastNotice()).toBe("Makina plan authoring failed: host session lookup unavailable")
    api.failParentLookup = false
    expect(planningOwnerRegistered("parent")).toBe(true)
    const output = await plan.execute({ action: "discover", objective: "add math" }, {
      [SESSION_ID_FIELD]: "parent",
      signal: new AbortController().signal,
      progress: () => Promise.resolve(),
    } as unknown as ToolContext)
    expect(JSON.parse(String(output.content)).ok).toBe(true)
    // The admitted request's attachments still reach its discovery architect.
    expect(api.childInputs.map((input) => input.files)).toContainEqual([goal])
  } finally {
    await dispose()
  }
})

test("a rejected background run delivers a failure report that names its plan", async () => {
  await repository()
  const api = new CommandSessions()
  const { tool } = await command(api)
  const checkpoint = join(root, ".makina/factory", RESULT_SLUG, "state.json")
  // A directory in the checkpoint's place makes the next checkpoint write, and so the run, reject.
  api.onDevelop = async () => {
    api.onDevelop = undefined
    await rm(checkpoint, { force: true })
    await mkdir(checkpoint)
  }
  expect(await executeFactory(tool)).toStartWith("Makina factory failed: ")
  expect(await api.waitForReport()).toContain(
    `Makina factory failed for docs/plans/${RESULT_SLUG}: `,
  )
})

test("a cancelled implement or repair tool abandons a hung session lookup at once", async () => {
  await repository()
  const api = new CommandSessions()
  const { tool, tools } = await command(api)
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const implementCall = new AbortController()
  api.hangParentLookup = () => implementCall.abort(new Error("tool call cancelled"))
  // The default test timeout is far below the host lookup bound, so only cancellation settles it.
  expect(await executeFactory(tool, { signal: implementCall.signal })).toBe(
    "Makina factory report:\n\nstopped safely before starting: implementation was interrupted",
  )
  expect(await admissionTrace(api)).toEqual(notAdmitted(before))
  const repair = tools.get("repair")
  if (!repair) {
    throw new Error("repair tool missing")
  }
  const repairCall = new AbortController()
  api.hangParentLookup = () => repairCall.abort(new Error("tool call cancelled"))
  const result = await repair.execute({ plan: "1" }, {
    [SESSION_ID_FIELD]: "parent",
    signal: repairCall.signal,
    progress: () => Promise.resolve(),
  } as unknown as ToolContext)
  expect(JSON.parse(String(result.content))).toMatchObject({ ok: false })
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
})

test("a plan command refused before admission keeps the conversation's retained discovery", async () => {
  await repository()
  const api = new CommandSessions()
  const { commands, tools } = await command(api)
  const plan = tools.get("plan")
  if (!plan) {
    throw new Error("planning tool missing")
  }
  const execute = async (
    input: unknown,
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> => {
    const output = await plan.execute(input, {
      [SESSION_ID_FIELD]: "parent",
      signal: new AbortController().signal,
      progress: () => Promise.resolve(),
    } as unknown as ToolContext)
    return JSON.parse(String(output.content))
  }
  const discovered = await execute({ action: "discover", objective: "add math" })
  expect(discovered.ok).toBe(true)
  const discoveryChildren = api.children.length
  api.failParentLookup = true
  await runCommand(commands, PLAN_COMMAND_NAME, { text: `/${PLAN_COMMAND_NAME} add math` })
  expect(api.lastNotice()).toContain(
    "Makina plan authoring failed: host session lookup unavailable",
  )
  api.failParentLookup = false
  const authored = await execute({ action: "author", slug: "", plans: [] })
  expect(authored.ok).toBe(false)
  expect(authored.error).not.toContain("run discovery from the main chat before authoring")
  // The retained run answers a repeated discovery without admitting another architect.
  expect(await execute({ action: "discover", objective: "add math" })).toEqual(discovered)
  expect(api.children).toHaveLength(discoveryChildren)
})

test("the env helpers restore set and unset variables and remove the state home on failure", async () => {
  const name = "MAKINA_TEST_WITH_ENV"
  const previousStateHome = hostEnvironment().XDG_STATE_HOME
  assignEnv(name, "original")
  let seen = ""
  try {
    await expect(
      withStateHome(COMMAND_STATE_PREFIX, (stateHome) => {
        seen = stateHome
        return withEnv({ [name]: undefined }, () => {
          expect(hostEnvironment().XDG_STATE_HOME).toBe(stateHome)
          expect(hostEnvironment()[name]).toBeUndefined()
          return Promise.reject(new Error("boom"))
        })
      }),
    ).rejects.toThrow("boom")
    expect(hostEnvironment()[name]).toBe("original")
    expect(hostEnvironment().XDG_STATE_HOME).toBe(previousStateHome)
    expect(seen).not.toBe("")
    expect(await pathPresent(seen)).toBe(false)
  } finally {
    assignEnv(name, undefined)
  }
})

test("a folder outside Git loads without an auto-resume skip diagnostic, since Git's own failure there is the expected skip", async () => {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const outside = await mkdtemp(join(fixtureScratchRoot(), "makina-outside-"))
  const logs: string[] = []
  try {
    const { dispose } = await command(new CommandSessions(), true, undefined, {
      directory: outside,
      setup: { log: (message: string) => logs.push(message) },
    })
    // Unload drains the held auto-resume pass before the log is read.
    await dispose()
    expect(logs.filter((line) => line.startsWith("auto-resume skipped for"))).toEqual([])
  } finally {
    await removeFixtures([outside])
  }
})
