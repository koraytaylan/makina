/** The shared fixture of the item-reading suites: a math repository, a planner whose readers are scripted, and readers of what a reading left. */
import { afterEach, beforeEach } from "bun:test"
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { gitOk } from "@makina/core/git.ts"
import type { ItemReadingOutcome, ItemReadingPhase } from "@makina/core/itemReadingTypes.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import type { PromptInput } from "@makina/core/sessions.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { mathRepository } from "@makina/core/test/planFixture.ts"
import type { WorkItem, WorkItemPart } from "@makina/core/workSource.ts"
import { neutralView } from "./neutralSession.ts"
import { PlanningApi } from "./planningApi.ts"
import { signal } from "./planningApiState.ts"

const ITEM_TITLE = "Architect: reading the item"
const TASK_TITLE_PREFIX = "Architect: reading task "
/** What the host appends to a role session's title before the model it runs on. */
const MODEL_SEPARATOR = " · "
const CORRECTION_PREFIX = "Format correction only, not a new reading:"

/** An item reply a reader may give. */
const ITEM_REPLY = {
  toolchains: ["git", "bun"],
  setup: [],
  baseline: { name: "tree-clean", command: "git diff --check" },
  checks: [{ name: "math-probe", command: "bun run checks/math.ts" }],
  notes: "Nothing is missing.",
}

/** A part reply a reader may give for the file `file`. */
function partReply(file: string, changes: Record<string, unknown> = {}): string {
  return JSON.stringify({
    touches: [file],
    checks: [],
    dependsOn: [],
    role: "developer",
    notes: "",
    ...changes,
  })
}

/** The factory settings of the fixture repository: two concurrent readers and pinned models. */
const FACTORY_SETTINGS = [
  'base_branch = "main"',
  "concurrency = 2",
  "[models]",
  `architect = "${["test", "architect#high"].join("/")}"`,
  `reviewer = "${["test", "reviewer#medium"].join("/")}"`,
  "",
].join("\n")
const TEST_TIMEOUT_MS = 60_000
const roots: string[] = []
const planners: Planning[] = []
const restoreEnv = captureEnv(["XDG_STATE_HOME"])
let stateHome = ""

/** Registers the state home and fixture teardown each item-reading test file shares. */
function registerReadingHooks(): void {
  beforeEach(async () => {
    await mkdir(fixtureScratchRoot(), { recursive: true })
    stateHome = await realpath(await mkdtemp(join(fixtureScratchRoot(), "item-reading-state-")))
    assignEnv("XDG_STATE_HOME", stateHome)
  })
  afterEach(async () => {
    await Promise.all(planners.splice(0).map((planner) => planner.dispose()))
    await removeFixtures([...roots.splice(0), stateHome])
    restoreEnv()
  })
}

/** The title a reading's role session was asked for, without the model the host appends; undefined for any other session. */
function readerTitle(title: string): string | undefined {
  const [asked = ""] = title.split(MODEL_SEPARATOR)
  if (asked === ITEM_TITLE || asked.startsWith(TASK_TITLE_PREFIX)) {
    return asked
  }
  return undefined
}

/** The offline planning fake, with its item and task readers scripted in order. */
class ReadingApi extends PlanningApi {
  /** Replies the item reader gives, in order: its turn and then any correction. */
  readonly itemReplies: string[] = []
  /** Replies each task's reader gives, by key, in order. */
  readonly partReplies = new Map<string, string[]>()
  /** Titles of every session a reading created, in order. */
  readonly readerTitles: string[] = []
  /** Runs when a reader of a task is prompted, before it replies. */
  partStarted?: (key: string) => Promise<void>
  /** Titles of readers that edit their read-only checkout when prompted. */
  readonly editing = new Set<string>()

  override async prompt(input: PromptInput): Promise<{ id?: string }> {
    const session = this.sessions.get(input.sessionID)
    const title = readerTitle(session?.title ?? "")
    if (!(session && title)) {
      return await super.prompt(input)
    }
    this.prompts.push(input.text)
    session.messages.push({ type: "user", id: input.id, text: input.text })
    const reply = await this.readerReply(title, session.directory, input.text)
    session.messages.push({
      type: "assistant",
      id: crypto.randomUUID(),
      content: [{ type: "text", text: reply }],
    })
    return { id: input.id }
  }

  private async readerReply(title: string, directory: string, text: string): Promise<string> {
    if (!text.startsWith(CORRECTION_PREFIX)) {
      this.readerTitles.push(title)
    }
    if (this.editing.has(title)) {
      await writeFile(join(directory, "stray.txt"), "a reader must stay read-only")
    }
    if (title === ITEM_TITLE) {
      return this.itemReplies.shift() ?? JSON.stringify(ITEM_REPLY)
    }
    const key = title.slice(TASK_TITLE_PREFIX.length)
    await this.partStarted?.(key)
    return this.partReplies.get(key)?.shift() ?? partReply(`src/${key}.ts`)
  }
}

/** A math repository and a planner over a scripted fake. */
async function readerFor(
  log: (message: string) => void = noop,
): Promise<{ root: string; api: ReadingApi; planner: Planning }> {
  const root = await mkdtemp(join(fixtureScratchRoot(), "item-reading-"))
  roots.push(root)
  await mathRepository(root, FACTORY_SETTINGS)
  const api = new ReadingApi(root)
  const planner = new Planning(neutralView(api), () => Promise.resolve(true), log, {
    toolCalling: "direct",
  })
  api.planner = planner
  planners.push(planner)
  return { root, api, planner }
}

function part(key: string, changes: Partial<WorkItemPart> = {}): WorkItemPart {
  return {
    key,
    title: `Sub-item ${key}`,
    body: `Write the function of ${key}.`,
    url: `https://tracker.example/${key}`,
    open: true,
    ...changes,
  }
}

/** An item with three open sub-items and one closed. */
function itemWithParts(changes: Partial<WorkItem> = {}): WorkItem {
  return {
    key: "ABC-12",
    title: "Integer math",
    body: "Add integer math.",
    url: "https://tracker.example/ABC-12",
    comments: ["A note from the author."],
    parts: [
      part("201"),
      part("202", { blockedBy: ["201"] }),
      part("203"),
      part("204", { open: false }),
    ],
    ...changes,
  }
}

/** One reading of `item` in `sessionId`, recording its phases. */
function read(
  planner: Pick<Planning, "readItem">,
  item: WorkItem,
  options: { sessionId?: string; signal?: AbortSignal } = {},
) {
  const phases: (ItemReadingPhase | undefined)[] = []
  const settled: Promise<ItemReadingOutcome> = planner.readItem({
    sessionId: options.sessionId ?? crypto.randomUUID(),
    source: "GitHub",
    item,
    onPhase: (phase) => phases.push(phase),
    signal: options.signal ?? signal(),
  })
  return { settled, phases }
}

/** What a reading that did not end ready must have left: no branch, no record, no checkout. */
async function nothingLeft(root: string): Promise<{
  branches: string
  records: number
  worktrees: number
}> {
  return {
    branches: (await gitOk(root, ["branch", "--list", "plans/*"])).trim(),
    records: (await listPlanningRecords(root)).length,
    worktrees: (await gitOk(root, ["worktree", "list", "--porcelain"]))
      .split("\n")
      .filter((line) => line.startsWith("worktree ")).length,
  }
}

export {
  ITEM_REPLY,
  ITEM_TITLE,
  itemWithParts,
  nothingLeft,
  part,
  partReply,
  ReadingApi,
  read,
  readerFor,
  registerReadingHooks,
  TASK_TITLE_PREFIX,
  TEST_TIMEOUT_MS,
}
