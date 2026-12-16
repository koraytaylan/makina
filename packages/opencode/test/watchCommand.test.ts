/**
 * `/makina-watch` on OpenCode: its three forms and refusals, and the watch's restart at a plugin
 * load, which resumes only the watch whose record names this location's conversation.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import {
  readWatchRecord,
  startAutoModeControl,
  startWatchControl,
  watchIsLive,
  watchRecordPath,
  writeWatchRecord,
} from "@makina/core/modeControl.ts"
import { repositoryIdentity } from "@makina/core/stateHome.ts"
import {
  plantUnverifiableAutoMode,
  plantUnverifiableWatch,
} from "@makina/core/test/modeControlFixtures.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import { HOLD_MS, STARTED_AT } from "./watchHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

/** Polls a watch is given to end: its control looks for its stop marker every half second. */
const STOP_POLLS = { attempts: 300, intervalMs: 10 }
/** Polls that outlast a watch's first look for a stop marker, half a second after its start. */
const AFTER_FIRST_POLL = { attempts: 80, intervalMs: 10 }
const RESUMED = "Makina watch resumed after a host plugin reload"
/** How every wait notice of a running watch ends. */
const WAIT_ENDING = "; it looks again every "

/** The fixture repository, its one plan completed, so a watch has nothing to implement. */
async function idleRepository(): Promise<void> {
  await repository()
  await writeFile(
    join(root, `docs/plans/${RESULT_SLUG}/STATUS.md`),
    "---\nstatus: completed\n---\n# Status\n\nCompleted.\n",
  )
  await commitAll(root, "chore: complete the plan")
}

/** Runs `/makina-watch <argument>` in `session` and answers the notice it gave there. */
async function watch(
  api: CommandSessions,
  commands: Awaited<ReturnType<typeof command>>["commands"],
  argument = "",
  session = "parent",
): Promise<string> {
  const before = api.notices.length
  await commands.get("makina-watch")?.execute({
    [SESSION_ID_FIELD]: session,
    prompt: { text: `/makina-watch ${argument}`.trim() },
    delivery: "steer",
  } as never)
  // The running watch's own notices may arrive meanwhile; the command's answer is the other one.
  const answer = api.notices.slice(before).find((notice) => {
    if (notice.sessionID !== session) {
      return false
    }
    const text = String(notice.description)
    if (argument === "status") {
      return text.includes("\nPlans in review")
    }
    return !text.includes(WAIT_ENDING)
  })
  return String(answer?.description)
}

/** Whether a notice containing `text` reached the conversation. */
function noticed(api: CommandSessions, text: string): boolean {
  return api.notices.some((notice) => String(notice.description).includes(text))
}

test("the watch starts, refuses a second start in another conversation, says its status and stops", async () => {
  await idleRepository()
  const api = new CommandSessions(() => root)
  const { commands } = await command(api)
  expect(await watch(api, commands)).toBe(
    "Makina watch started: it implements the approved plans, lands each finished plan on main, and looks for work every 60 s until /makina-watch stop or /makina-stop ends it.",
  )
  expect(await watch(api, commands, "", "other")).toBe(
    "Makina watch refused: a watch is already running for this repository in another conversation; /makina-watch status shows what it is doing and /makina-watch stop ends it",
  )
  const status = await watch(api, commands, "status")
  expect(status).toStartWith("Makina watch: on since 2")
  expect(status).toContain(" in this conversation. Last: ")
  expect(status).toEndWith("\nPlans in review: none.\nWork: the approved plans.")
  expect(await watch(api, commands, "stop")).toBe(
    "Stop requested for the watch: it ends at once and stops the run it started; landed work is preserved.",
  )
  expect(await pollUntil(async () => !(await watchIsLive(root)), STOP_POLLS)).toBe(true)
  expect(await readWatchRecord(root)).toBeUndefined()
  expect(
    await pollUntil(() => Promise.resolve(noticed(api, "Makina watch stopped after")), STOP_POLLS),
  ).toBe(true)
  expect(await watch(api, commands, "stop")).toBe("No watch is running for this repository.")
  expect(await watch(api, commands, "status")).toBe(
    "Makina watch: off.\nPlans in review: none.\nWork: the approved plans.",
  )
})

test("a watch whose lock cannot be verified is never called running: a start is refused and the status says so, both with the cause", async () => {
  await idleRepository()
  const api = new CommandSessions(() => root)
  const { commands } = await command(api)
  const unverified = await plantUnverifiableWatch(root)
  expect(await watch(api, commands)).toBe(`Makina watch refused: ${unverified}`)
  expect(await watch(api, commands, "status")).toBe(
    `Makina watch: ${unverified}.\nPlans in review: none.\nWork: the approved plans.`,
  )
  expect(await readWatchRecord(root)).toBeUndefined()
})

test("an auto mode whose lock cannot be verified is never called running: a watch start is refused with the cause", async () => {
  await idleRepository()
  const api = new CommandSessions(() => root)
  const { commands } = await command(api)
  const unverified = await plantUnverifiableAutoMode(root)
  expect(await watch(api, commands)).toBe(`Makina watch refused: ${unverified}`)
  expect(await watchIsLive(root)).toBe(false)
  expect(await readWatchRecord(root)).toBeUndefined()
})

test("a stop over a watch lock that cannot be verified names the cause and says a stop was requested in case one runs, and leaves no stop for the next watch", async () => {
  await idleRepository()
  const api = new CommandSessions(() => root)
  const { commands } = await command(api)
  const unverified = await plantUnverifiableWatch(root)
  expect(await watch(api, commands, "stop")).toBe(
    `Makina watch: ${unverified}. A stop was requested in case one runs: a running watch ends at once and stops the run it started; landed work is preserved.`,
  )
  // The person does what the cause says: removes the lock, then starts a watch.
  await rm(join(dirname(watchRecordPath(await repositoryIdentity(root))), "watch.lock"))
  expect((await watch(api, commands)).startsWith("Makina watch started")).toBe(true)
  // Its first look for a stop marker is the half second after its start.
  expect(await pollUntil(async () => !(await watchIsLive(root)), AFTER_FIRST_POLL)).toBe(false)
  expect(await watch(api, commands, "stop")).toBe(
    "Stop requested for the watch: it ends at once and stops the run it started; landed work is preserved.",
  )
  expect(await pollUntil(async () => !(await watchIsLive(root)), STOP_POLLS)).toBe(true)
})

test("an argument the command does not take, settings that do not parse and a live auto mode are refused", async () => {
  await idleRepository()
  const api = new CommandSessions(() => root)
  const { commands } = await command(api)
  expect(await watch(api, commands, "now")).toBe(
    "Makina watch refused: unexpected argument; Usage: /makina-watch [stop|status]",
  )
  const auto = await startAutoModeControl(root, new AbortController().signal)
  expect(await watch(api, commands)).toBe(
    "Makina watch refused: auto mode is running for this repository, and both would start the same plans; let it finish or end it with /makina-stop, then run /makina-watch again",
  )
  await auto.dispose()
  await writeFile(join(root, ".makina/factory.toml"), "base_branch = [\n")
  expect(await watch(api, commands)).toStartWith(
    "Makina watch refused: the factory settings cannot be read: ",
  )
  expect(await watchIsLive(root)).toBe(false)
  expect(await readWatchRecord(root)).toBeUndefined()
})

test("a load resumes the watch its record names here; an unload keeps it on, a stop with none running turns it off", async () => {
  await idleRepository()
  await writeWatchRecord(root, { root, sessionId: "parent", startedAt: STARTED_AT })
  const api = new CommandSessions(() => root)
  const { commands, dispose } = await command(api)
  expect(await pollUntil(() => noticed(api, RESUMED), STOP_POLLS)).toBe(true)
  expect(await watchIsLive(root)).toBe(true)
  expect(await watch(api, commands, "status")).toContain(
    `on since ${new Date(STARTED_AT).toISOString()} in this conversation`,
  )
  await dispose()
  expect(await watchIsLive(root)).toBe(false)
  expect(await readWatchRecord(root)).toEqual({ root, sessionId: "parent", startedAt: STARTED_AT })
  expect(noticed(api, "Makina watch was interrupted by a host plugin reload")).toBe(true)

  const later = new CommandSessions(() => root)
  later.locate("parent", join(root, "src"))
  const { commands: laterCommands } = await command(later)
  await Bun.sleep(HOLD_MS)
  // The conversation the record names is elsewhere, so this load leaves the watch for that one.
  expect(noticed(later, RESUMED)).toBe(false)
  expect(await watchIsLive(root)).toBe(false)
  expect(await watch(later, laterCommands, "stop")).toBe(
    "No watch is running for this repository; the watch that would have resumed at the next plugin load is turned off and will not resume.",
  )
  expect(await readWatchRecord(root)).toBeUndefined()
})

test("a load does not resume a watch while one of the repository is live", async () => {
  await idleRepository()
  await writeWatchRecord(root, { root, sessionId: "parent", startedAt: STARTED_AT })
  const live = await startWatchControl(root, new AbortController().signal)
  try {
    const api = new CommandSessions(() => root)
    await command(api)
    await Bun.sleep(HOLD_MS)
    expect(noticed(api, RESUMED)).toBe(false)
    expect(await readWatchRecord(root)).toEqual({
      root,
      sessionId: "parent",
      startedAt: STARTED_AT,
    })
  } finally {
    await live.dispose()
  }
})
