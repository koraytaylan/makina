import { acquireLock } from "@makina/core/checkpointLock.ts"
/**
 * A watch run against the fixture repository with recording ports: every start, intake step,
 * source read and poll wait is counted, every notice and log line kept, and the stop marker
 * polled fast, so a test proves what each pass did without a real model, tracker or timer of
 * seconds. `deliveredRun` saves a fixture plan's run as a delivery left it.
 */

import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { saveCheckpoint } from "@makina/core/checkpoint.ts"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import type { IntakeInputs, IntakeStep } from "@makina/core/intakeTypes.ts"
import { RunLocks } from "@makina/core/lockOwner.ts"
import {
  readWatchRecord,
  requestWatchStop,
  type WatchScope,
  type WatchStart,
} from "@makina/core/modeControl.ts"
import type { RunEnding } from "@makina/core/pluginContract.ts"
import type { ImplementationStart } from "@makina/core/pluginImplementTool.ts"
import { PluginLifetime } from "@makina/core/pluginLifetime.ts"
import type { Notifier } from "@makina/core/sessionActivity.ts"
import { LABEL } from "@makina/core/test/intakeFixture.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { beginWatch } from "@makina/core/watch.ts"
import type { WatchPorts } from "@makina/core/watchSession.ts"
import type { WorkItem, WorkSource } from "@makina/core/workSource.ts"
import { trackerTarget } from "@makina/core/workSource.ts"
import { RESULT_SLUG } from "./commandSessions.ts"
import { root } from "./pluginImplementationHarness.ts"

/** The request a delivered run of a fixture plan names. */
const REQUEST_URL = "https://github.com/owner/name/pull/7"
/** Hex digits of a full SHA-1 object id. */
const SHA1_HEX_LENGTH = 40
/** The conversation the watch reports to. */
const WATCH_SESSION = "parent"
/** When the watch was started, in milliseconds since the epoch. */
const STARTED_AT = 1_700_000_000_000
/** A poll interval no test outlasts: a pass that waits does not come again during the test. */
const LONG_POLL_MS = 600_000
/** A poll interval short enough for a test to see several passes. */
const SHORT_POLL_MS = 10
/** How often the watch looks for its stop marker in a test. */
const CONTROL_POLL_MS = 10
/** Polls for something the watch does in the background. */
const WATCH_POLLS = { attempts: 500, intervalMs: 10 }
/** Time a watch that should stay still is given to move by mistake. */
const HOLD_MS = 150
const ORIGINAL_TRACKER = "acme/widgets"
const OTHER_TRACKER = "acme/other"
const TOKEN_VARIABLE = "MAKINA_TEST_VARIABLE"

/** One recorded watch: its ports' calls, its notices and log, and its plugin lifetime. */
interface WatchProbe {
  readonly lifetime: PluginLifetime
  readonly notices: string[]
  readonly outcomes: string[]
  readonly logs: string[]
  readonly starts: string[]
  readonly intakes: IntakeInputs[]
  sourceReads: number
  /** How many poll waits the watch began, each after a pass that found nothing to do or failed. */
  waits: number
}

/** A start whose run is admitted and settles as `ending` settles. */
function startedRun(content: string, ending: Promise<RunEnding>): Promise<ImplementationStart> {
  return Promise.resolve({ result: { content, started: true }, settled: ending })
}

/** A start the host refused with `content`, as `/makina-implement <plan>` refuses one. */
function refusedStart(content: string): Promise<ImplementationStart> {
  return Promise.resolve({
    result: { content, failed: true },
    settled: Promise.resolve<RunEnding>("unfinished"),
  })
}

/** A tracker the ports hand intake; intake itself is the port the tests replace. */
function fakeSource(): WorkSource {
  return {
    target: trackerTarget("github", "https://api.github.com", ORIGINAL_TRACKER),
    name: "GitHub",
    items: () => Promise.resolve([]),
    comment: () => Promise.resolve(undefined),
    mark: () => Promise.resolve(),
  }
}

/** Settings read by scoped tests. Omitting the project makes the tracker resolve from origin. */
async function trackerSettings(
  project: string | null = ORIGINAL_TRACKER,
  apiUrl?: string,
): Promise<void> {
  const github = ["[github]", `token_env = "${TOKEN_VARIABLE}"`]
  if (project !== null) {
    github.push(`repository = "${project}"`)
  }
  if (apiUrl !== undefined) {
    github.push(`api_url = "${apiUrl}"`)
  }
  await writeFile(
    join(root, ".makina/factory.toml"),
    [
      ...github,
      "[source]",
      'kind = "github"',
      'approve = "automatic"',
      `labels = ["${LABEL}"]`,
      "",
    ].join("\n"),
  )
}

/** A tracker item intake names in its steps. */
const ITEM: WorkItem = {
  key: "7",
  title: "Add a widget",
  body: "",
  url: "https://example.invalid/issues/7",
}

/** Start a watch of the fixture repository with recording ports, `ports` replacing any of them. */
async function startWatch(
  ports: Partial<WatchPorts> = {},
  scope: WatchScope & Pick<WatchStart, "history"> = {},
  onNotice?: Notifier["notice"],
): Promise<WatchProbe> {
  const probe: WatchProbe = {
    lifetime: new PluginLifetime(),
    notices: [],
    outcomes: [],
    logs: [],
    starts: [],
    intakes: [],
    sourceReads: 0,
    waits: 0,
  }
  const notice = (text: string, signal?: AbortSignal): Promise<void> => {
    probe.notices.push(text)
    return onNotice?.(text, signal) ?? Promise.resolve()
  }
  const outcome = (text: string): Promise<void> => {
    probe.outcomes.push(text)
    return Promise.resolve()
  }
  const notify: Notifier = { report: (text) => notice(text), notice, progress: notice, outcome }
  const given: WatchPorts = {
    start: (slug) => startedRun(`started ${slug}`, Promise.resolve("landed")),
    lookLinked: () => Promise.reject(new Error("unexpected linked review")),
    intake: () => Promise.resolve<IntakeStep>({ kind: "idle" }),
    read: () => Promise.reject(new Error("no reading in this test")),
    source: () => Promise.resolve(undefined),
    pollMs: () => LONG_POLL_MS,
    controlPollMs: CONTROL_POLL_MS,
    ...ports,
  }
  // Every call is counted before the given port answers it.
  const recording: WatchPorts = {
    ...given,
    start: (slug, signal, withoutRound, config) => {
      probe.starts.push(slug)
      return given.start(slug, signal, withoutRound, config)
    },
    intake: (inputs) => {
      probe.intakes.push(inputs)
      return given.intake(inputs)
    },
    source: (repository, config, tracker) => {
      probe.sourceReads += 1
      return given.source(repository, config, tracker)
    },
    pollMs: (config) => {
      probe.waits += 1
      return given.pollMs(config)
    },
  }
  await beginWatch(
    {
      log: (line) => {
        probe.logs.push(line)
      },
      lifetime: probe.lifetime,
      notify,
      ports: recording,
    },
    { sessionId: WATCH_SESSION, root, startedAt: STARTED_AT, ...scope },
    parseFactoryConfig(""),
  )
  return probe
}

/**
 * Saves the run of plan `slug` in `phase`, with the record of its delivered request after `rounds`.
 * `closed` is what the record says of a closed request: true as a look that found it closed leaves
 * it, false as a delivery writes it, and absent as a record written before either did.
 */
async function deliveredRun(
  phase: "review" | "stopped",
  rounds = 0,
  slug = RESULT_SLUG,
  closed?: boolean,
): Promise<void> {
  await saveCheckpoint(root, {
    slug,
    planDir: `docs/plans/${slug}`,
    baseBranch: "main",
    base: await revParse(root, "HEAD"),
    phase,
    planBranch: `plan/${slug}`,
    integrationWorktree: join(root, ".makina/factory", slug, "integration"),
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
    delivery: {
      forge: "github",
      number: 7,
      url: REQUEST_URL,
      branch: `plan/${slug}`,
      head: "a".repeat(SHA1_HEX_LENGTH),
      rounds,
      ...(closed !== undefined && { closed }),
    },
  })
}

/** Whether the watch said `text` in time. */
function said(probe: WatchProbe, text: string): Promise<boolean> {
  return pollUntil(() => probe.notices.includes(text), WATCH_POLLS)
}

/** Ask the watch to stop as `/makina-watch stop` does, and wait until it ended. */
async function stopWatch(probe: WatchProbe): Promise<string | undefined> {
  await requestWatchStop(root)
  await pollUntil(() => probe.outcomes.length > 0, WATCH_POLLS)
  await probe.lifetime.settled()
  return probe.outcomes.at(-1)
}

/** Unload the plugin instance the watch runs in, and wait until it ended. */
async function unloadWatch(probe: WatchProbe): Promise<string | undefined> {
  probe.lifetime.end()
  await probe.lifetime.settled()
  return probe.outcomes.at(-1)
}

/** The watch's record of the fixture repository, if any. */
function watchRecord() {
  return readWatchRecord(root)
}

/** A run of the fixture plan the watch starts, holding its lock until `ending` settles. */
function heldRun(): {
  start: () => ReturnType<typeof startedRun>
  ending: PromiseWithResolvers<RunEnding>
  locked: () => boolean
  release: () => Promise<void>
} {
  const ending = Promise.withResolvers<RunEnding>()
  let release: (() => Promise<void>) | undefined
  return {
    start: async () => {
      const runLocks = new RunLocks()
      release = await acquireLock(root, RESULT_SLUG, { runLocks })
      const settled = ending.promise.finally(release)
      return { ...(await startedRun("started", settled)), runLocks }
    },
    ending,
    release: () => release?.() ?? Promise.resolve(),
    locked: () => release !== undefined,
  }
}

export type { WatchProbe }
export {
  deliveredRun,
  fakeSource,
  HOLD_MS,
  heldRun,
  ITEM,
  ORIGINAL_TRACKER,
  OTHER_TRACKER,
  REQUEST_URL,
  refusedStart,
  SHORT_POLL_MS,
  STARTED_AT,
  said,
  startedRun,
  startWatch,
  stopWatch,
  TOKEN_VARIABLE,
  trackerSettings,
  unloadWatch,
  WATCH_POLLS,
  WATCH_SESSION,
  watchRecord,
}
