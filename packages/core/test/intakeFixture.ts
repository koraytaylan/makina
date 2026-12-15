/**
 * What the intake suites share: a math repository with its planning branch fixtures, a loopback
 * GitHub source, a scripted source that numbers its comments, a scripted fake of
 * `Planning.readItem` that makes real reviewed planning branches, and the inputs of one intake step
 * with the notices and log lines it gave.
 */
import { errorMessage } from "../src/errorMessage.ts"
import type { HttpLimits } from "../src/httpClient.ts"
import { readIntakeRecord } from "../src/intakeRecord.ts"
import type { IntakeRecord } from "../src/intakeRecordShape.ts"
import { itemDigest } from "../src/intakeText.ts"
import type { IntakeInputs } from "../src/intakeTypes.ts"
import type {
  ItemReading,
  ItemReadingOutcome,
  ItemReadingRequest,
  LeftOut,
  TaskReading,
} from "../src/itemReadingTypes.ts"
import { createPlanningBranch } from "../src/planningBranch.ts"
import { githubSource } from "../src/sourceGithub.ts"
import { trackerTarget, type WorkItem, type WorkSource } from "../src/workSource.ts"
import { parsedLines } from "./configRefusal.ts"
import type { FakeGithub } from "./fakeGithub.ts"
import { FAST_LIMITS } from "./httpServer.ts"
import { reviewedBatch } from "./planFixture.ts"
import { fixture, mathCore } from "./planningBranchFixture.ts"

/** The token the fake GitHub takes; not a real one. */
const TOKEN = "test-token"
/** The repository the fake GitHub hosts. */
const REPOSITORY = "acme/widgets"
/** The label the source admits. */
const LABEL = "makina"
/** The fast limits with room for a listing page. */
const INTAKE_LIMITS: HttpLimits = { ...FAST_LIMITS, maxBytes: 262_144 }

/** What one scripted reading does. */
type ScriptedReading =
  | {
      readonly kind: "ready"
      readonly slug: string
      /** What the readers found beyond the defaults: the item's own findings. */
      readonly reading?: Partial<ItemReading>
      /** What they found for the task at the same index, beyond the defaults. */
      readonly tasks?: readonly Partial<TaskReading>[]
    }
  /** Declined: the item whole, or every sub-item of it, which `left` names with a reason. */
  | { readonly kind: "declined"; readonly cause: string; readonly left?: readonly LeftOut[] }
  | { readonly kind: "failed"; readonly cause: string }
  /** Waits until its signal aborts, then resolves stopped, as the real reading does. */
  | { readonly kind: "stopped" }
  /** Refuses at once, as `readItem` does when its conversation already reads one. */
  | { readonly kind: "refused" }

/** A fake reader: the requests it was given. */
interface FakeReader {
  readonly read: (request: ItemReadingRequest) => Promise<ItemReadingOutcome>
  readonly requests: ItemReadingRequest[]
  /** Resolves once a reading has started, for a test that aborts it. */
  readonly started: Promise<void>
}

/** The baseline check of a default reading. */
const BASELINE = { name: "baseline", command: "bun test" }

/**
 * The reading of `item` the reader's script gives: one task per open sub-item that the script's
 * `reading.left` does not leave out, else one for the item.
 */
function readingOf(item: WorkItem, step: Extract<ScriptedReading, { kind: "ready" }>): ItemReading {
  const leftKeys = (step.reading?.left ?? []).map((left) => left.key)
  const open = (item.parts ?? [])
    .filter((part) => part.open && !leftKeys.includes(part.key))
    .map((part) => part.key)
  let keys = [item.key]
  if (open.length > 0) {
    keys = open
  }
  const tasks = keys.map(
    (key, index): TaskReading => ({
      key,
      touches: ["src/math.ts"],
      checks: [{ name: "unit tests", command: "bun test" }],
      dependsOn: [],
      role: "developer",
      notes: "",
      ...step.tasks?.[index],
    }),
  )
  return {
    toolchains: [],
    setup: [],
    baseline: BASELINE,
    checks: [],
    notes: "",
    tasks,
    left: [],
    ...step.reading,
  }
}

async function readyReading(
  root: string,
  request: ItemReadingRequest,
  step: Extract<ScriptedReading, { kind: "ready" }>,
): Promise<ItemReadingOutcome> {
  const record = await createPlanningBranch(root, step.slug, "main", [
    { ...mathCore, slug: step.slug },
  ])
  const reviewed = await reviewedBatch(record)
  return {
    kind: "ready",
    branch: reviewed.branch,
    plan: step.slug,
    reading: readingOf(request.item, step),
  }
}

function stoppedReading(signal: AbortSignal): Promise<ItemReadingOutcome> {
  return new Promise((resolve) => {
    const stop = (): void => resolve({ kind: "stopped", cause: errorMessage(signal.reason) })
    if (signal.aborted) {
      stop()
    }
    signal.addEventListener("abort", stop, { once: true })
  })
}

/** A reader that plays `script` in order, one step per call; a call past its end fails the test. */
function fakeReader(root: string, script: ScriptedReading[]): FakeReader {
  const requests: ItemReadingRequest[] = []
  const started = Promise.withResolvers<void>()
  const read = async (request: ItemReadingRequest): Promise<ItemReadingOutcome> => {
    const step = script.shift()
    if (step === undefined || step.kind === "refused") {
      throw new Error("refused: a reading is already active in this conversation")
    }
    requests.push(request)
    started.resolve()
    if (step.kind === "stopped") {
      return await stoppedReading(request.signal)
    }
    if (step.kind !== "ready") {
      return step
    }
    return await readyReading(root, request, step)
  }
  return { read, requests, started: started.promise }
}

/** The settings of a GitHub source on `github` with the given approval. */
function intakeConfig(github: FakeGithub, approve: "manual" | "automatic") {
  return parsedLines(
    'base_branch = "main"',
    "[github]",
    `token_env = "${TOKEN_VARIABLE}"`,
    `api_url = "${github.url}"`,
    `repository = "${REPOSITORY}"`,
    "[source]",
    'kind = "github"',
    `approve = "${approve}"`,
    `labels = ["${LABEL}"]`,
  )
}

/** The GitHub source the step reads, reaching `github` with `token`. */
function intakeSource(github: FakeGithub, token = TOKEN): WorkSource {
  return githubSource({ ...github.connection, token }, { labels: [LABEL] }, INTAKE_LIMITS)
}

/** A comment a scripted source was given and the id it answered. */
interface PostedComment {
  readonly key: string
  readonly text: string
  readonly id: string
}

/** A work source that lists `items`, numbers the comments it is given and records every call. */
interface ScriptedSource extends WorkSource {
  readonly posted: PostedComment[]
  /** Every whole read it was asked for: the item and the comment ids it was told were makina's. */
  readonly reads: { readonly item: WorkItem; readonly own: readonly string[] }[]
  readonly marks: string[]
}

/**
 * A GitHub-named source over `items`; its `comment` answers ids `c1`, `c2` and so on, and it reads
 * an item whole only when `read` is given, as the source of a tracker whose comments are read does.
 */
function scriptedSource(
  items: readonly WorkItem[],
  read?: (item: WorkItem, own: readonly string[]) => WorkItem | Promise<WorkItem>,
): ScriptedSource {
  const posted: PostedComment[] = []
  const reads: { item: WorkItem; own: readonly string[] }[] = []
  const marks: string[] = []
  const source: ScriptedSource = {
    target: trackerTarget("github", "https://api.github.com", REPOSITORY),
    name: "GitHub",
    posted,
    reads,
    marks,
    items: () => Promise.resolve(items),
    comment: (item, text) => {
      const id = `c${posted.length + 1}`
      posted.push({ key: item.key, text, id })
      return Promise.resolve(id)
    },
    mark: (item, mark) => {
      marks.push(`${item.key} ${mark}`)
      return Promise.resolve()
    },
  }
  if (read === undefined) {
    return source
  }
  return {
    ...source,
    read: async (item, own) => {
      reads.push({ item, own })
      return await read(item, own)
    },
  }
}

/** One step's inputs, the reader it reads with, and what it said. */
interface IntakeHarness {
  readonly root: string
  readonly inputs: IntakeInputs
  readonly record: (key: string | number) => Promise<IntakeRecord | undefined>
  readonly reader: FakeReader
  /** The reader's script; a test may add to it between steps. */
  readonly script: ScriptedReading[]
  readonly notices: string[]
  readonly logs: string[]
}

/** A fresh math repository and the inputs of an intake step over `github`. */
async function intakeHarness(
  github: FakeGithub,
  options: {
    approve?: "manual" | "automatic"
    script?: ScriptedReading[]
    source?: WorkSource
    signal?: AbortSignal
  } = {},
): Promise<IntakeHarness> {
  const root = await fixture()
  const notices: string[] = []
  const logs: string[] = []
  const script = options.script ?? []
  const reader = fakeReader(root, script)
  const inputs: IntakeInputs = {
    root,
    config: intakeConfig(github, options.approve ?? "automatic"),
    source: options.source ?? intakeSource(github),
    read: reader.read,
    sessionId: "intake-session",
    log: (message) => logs.push(message),
    notice: (text) => {
      notices.push(text)
      return Promise.resolve()
    },
    signal: options.signal ?? new AbortController().signal,
  }
  const record = (key: string | number) => readIntakeRecord(root, inputs.source.target, String(key))
  return { root, inputs, reader, script, notices, logs, record }
}

/** An open issue the source admits. */
function admittedIssue(github: FakeGithub, title: string, body = "Add it."): number {
  return github.addIssue({ title, body, labels: [LABEL] })
}

export const JIRA = trackerTarget("jira", "https://example.atlassian.net", "cloud")

export function githubTarget(github: FakeGithub) {
  return trackerTarget("github", github.connection.apiUrl, github.connection.repository)
}

/** The record of an approved item `issue` whose batch published the given plan. */
export function approvedRecord(github: FakeGithub, issue: number, plan: string): IntakeRecord {
  return {
    ...githubTarget(github),
    key: String(issue),
    url: `${github.url}/${REPOSITORY}/issues/${issue}`,
    title: "Add math",
    digest: itemDigest({ title: "Add math", body: "Add it." }),
    state: "approved",
    attempts: 1,
    branch: "plans/add",
    plans: [plan],
  }
}

export const TOKEN_VARIABLE = "INTAKE_TOKEN"
export type { FakeReader, IntakeHarness, PostedComment, ScriptedReading, ScriptedSource }
export {
  admittedIssue,
  fakeReader,
  INTAKE_LIMITS,
  intakeConfig,
  intakeHarness,
  intakeSource,
  LABEL,
  REPOSITORY,
  scriptedSource,
  TOKEN,
}
