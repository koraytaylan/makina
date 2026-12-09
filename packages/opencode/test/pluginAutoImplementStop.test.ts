/**
 * Auto mode obeys the kill switch's mode marker: once stopped it starts no further plan and ends
 * as stopped, never as failed; and it is refused while the repository's watch runs.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { cp } from "node:fs/promises"
import { join } from "node:path"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { liveModes, requestModeStop, startWatchControl } from "@makina/core/modeControl.ts"
import { plantUnverifiableWatch } from "@makina/core/test/modeControlFixtures.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

/** A second plan beside the fixture's, which a stopped auto mode must never start. */
const SECOND_SLUG = "0002-second"
/** Longer than the half second a mode's control takes to see its stop marker. */
const STOP_OBSERVED_MS = 700

/** Runs a bare `/makina-implement` in the parent conversation. */
async function bareImplement(api: CommandSessions): Promise<void> {
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
}

const noticeTexts = (api: CommandSessions): string[] =>
  api.notices.map((notice) => String(notice.description))

test("a stop of auto mode while its first plan runs ends it as stopped, and starts no further plan", async () => {
  await repository()
  await cp(join(root, `docs/plans/${RESULT_SLUG}`), join(root, `docs/plans/${SECOND_SLUG}`), {
    recursive: true,
  })
  await commitAll(root, `chore: add ${SECOND_SLUG}`)
  const api = new CommandSessions(() => root)
  api.onDevelop = async () => {
    api.onDevelop = undefined
    // The kill switch writes the mode's marker; the run's own marker is the kill switch's to write.
    const modes = await liveModes(root)
    await Promise.all(
      modes.filter((mode) => mode.kind === "auto").map((mode) => requestModeStop(root, mode)),
    )
    await Bun.sleep(STOP_OBSERVED_MS)
  }
  await bareImplement(api)
  const stopped = await api.waitForNoticeContaining("Makina auto mode stopped")
  expect(String(stopped.description)).toBe(
    "Makina auto mode stopped: a stop request ended it after 1 plan attempted, and it starts no further plan. Run /makina-implement to carry on with the remaining plans.",
  )
  expect(noticeTexts(api)).not.toContain(`Makina auto mode: implementing ${SECOND_SLUG}.`)
  expect(noticeTexts(api).some((text) => text.includes("auto mode finished"))).toBe(false)
  expect(await liveModes(root)).toEqual([])
})

test("a bare implement is refused while the repository's watch runs, and starts nothing", async () => {
  await repository()
  const watch = await startWatchControl(root, new AbortController().signal)
  try {
    const api = new CommandSessions(() => root)
    await bareImplement(api)
    expect(api.lastNotice()).toBe(
      "Makina auto mode refused: the watch is running for this repository and already implements every plan that is ready; /makina-watch status shows what it is doing.",
    )
    expect(api.children).toEqual([])
  } finally {
    await watch.dispose()
  }
})

test("a bare implement is refused while a watch may run under a lock that cannot be verified, with the cause, and starts nothing", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const unverified = await plantUnverifiableWatch(root)
  await bareImplement(api)
  expect(api.lastNotice()).toBe(`Makina auto mode refused: ${unverified}.`)
  expect(api.children).toEqual([])
})
