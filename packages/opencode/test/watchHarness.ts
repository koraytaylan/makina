/**
 * A watch run against the fixture repository with recording ports: every start, intake step and
 * source read is counted, every notice and log line kept, and the stop marker polled fast, so a
 * test proves what each pass did without a real model, tracker or timer of seconds.
 */
import { parseFactoryConfig } from "@makina/core/config.ts"
import type { IntakeInputs, IntakeStep } from "@makina/core/intakeTypes.ts"
import { readWatchRecord, requestWatchStop } from "@makina/core/modeControl.ts"
import type { RunEnding } from "@makina/core/pluginContract.ts"
import type { ImplementationStart } from "@makina/core/pluginImplementTool.ts"
import { PluginLifetime } from "@makina/core/pluginLifetime.ts"
import type { Notifier } from "@makina/core/sessionActivity.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { beginWatch } from "@makina/core/watch.ts"
import type { WatchPorts } from "@makina/core/watchSession.ts"
import type { WorkItem, WorkSource } from "@makina/core/workSource.ts"
import { root } from "./pluginImplementationHarness.ts"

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

/** One recorded watch: its ports' calls, its notices and log, and its plugin lifetime. */
interface WatchProbe {
  readonly lifetime: PluginLifetime
  readonly notices: string[]
  readonly outcomes: string[]
  readonly logs: string[]
  readonly starts: string[]
  readonly intakes: IntakeInputs[]
  sourceReads: number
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
    name: "GitHub",
    items: () => Promise.resolve([]),
    comment: () => Promise.resolve(),
    mark: () => Promise.resolve(),
    reference: (item) => `Closes #${item.key}`,
  }
}

/** A tracker item intake names in its steps. */
const ITEM: WorkItem = {
  key: "7",
  title: "Add a widget",
  body: "",
  url: "https://example.invalid/issues/7",
}

/** Start a watch of the fixture repository with recording ports, `ports` replacing any of them. */
async function startWatch(ports: Partial<WatchPorts> = {}, item?: string): Promise<WatchProbe> {
  const probe: WatchProbe = {
    lifetime: new PluginLifetime(),
    notices: [],
    outcomes: [],
    logs: [],
    starts: [],
    intakes: [],
    sourceReads: 0,
  }
  const notice = (text: string): Promise<void> => {
    probe.notices.push(text)
    return Promise.resolve()
  }
  const outcome = (text: string): Promise<void> => {
    probe.outcomes.push(text)
    return Promise.resolve()
  }
  const notify: Notifier = { report: notice, notice, progress: notice, outcome }
  const given: WatchPorts = {
    start: (slug) => startedRun(`started ${slug}`, Promise.resolve("landed")),
    intake: () => Promise.resolve<IntakeStep>({ kind: "idle" }),
    plan: () => Promise.reject(new Error("no planning in this test")),
    source: () => Promise.resolve(undefined),
    pollMs: () => LONG_POLL_MS,
    controlPollMs: CONTROL_POLL_MS,
    ...ports,
  }
  // Every call is counted before the given port answers it.
  const recording: WatchPorts = {
    ...given,
    start: (slug, signal, withoutRound) => {
      probe.starts.push(slug)
      return given.start(slug, signal, withoutRound)
    },
    intake: (inputs) => {
      probe.intakes.push(inputs)
      return given.intake(inputs)
    },
    source: (repository, config) => {
      probe.sourceReads += 1
      return given.source(repository, config)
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
    { sessionId: WATCH_SESSION, root, startedAt: STARTED_AT, ...(item !== undefined && { item }) },
    parseFactoryConfig(""),
  )
  return probe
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

export type { WatchProbe }
export {
  fakeSource,
  HOLD_MS,
  ITEM,
  refusedStart,
  SHORT_POLL_MS,
  STARTED_AT,
  said,
  startedRun,
  startWatch,
  stopWatch,
  unloadWatch,
  WATCH_POLLS,
  WATCH_SESSION,
  watchRecord,
}
