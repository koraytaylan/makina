/** What the Now view says of auto mode, and of a start makina refuses. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { loadNowView } from "@makina/core/nowViewLoad.ts"
import type { NowBlock } from "@makina/core/nowViewTypes.ts"
import { requestNamedStop } from "@makina/core/operationStop.ts"
import { modeMarkers, operationMarkers } from "@makina/core/stopTargets.ts"
import { blockedPlan, FIRST_SLUG, SECOND_SLUG, secondPlan } from "./autoPlanFixtures.ts"
import { CommandSessions } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  invokeAuto,
  noticeTexts,
  repository,
  root,
} from "./pluginImplementationHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

/** How long a test waits between two readings of the view, and how often it reads. */
const VIEW_POLL_MS = 25
const VIEW_POLLS = 200

async function autoBlock(): Promise<NowBlock | undefined> {
  const view = await loadNowView(root, { work: undefined })
  return view.blocks.find((block) => block.id.startsWith("operation:auto-mode-"))
}

/** The auto mode block of the view, read while auto mode says a line that holds `text`. */
function readingAutoBlock(api: CommandSessions, text: string) {
  const read: (NowBlock | undefined)[] = []
  const post = api.synthetic.bind(api)
  api.synthetic = async (input) => {
    if (read.length === 0 && String(input.description).includes(text)) {
      read.push(await autoBlock())
    }
    return post(input)
  }
  return read
}

/** Wait until the auto mode block reads `headline`, or is gone when `headline` is undefined. */
async function eventuallyShown(headline: string | undefined, left = VIEW_POLLS): Promise<void> {
  const block = await autoBlock()
  if (block?.headline === headline) {
    return
  }
  if (left === 0) {
    throw new Error(`the view still reads ${block?.headline ?? "no auto mode block"}`)
  }
  await Bun.sleep(VIEW_POLL_MS)
  await eventuallyShown(headline, left - 1)
}

test("the Now view carries auto mode with its stop, and keeps why it ended", async () => {
  await repository()
  await blockedPlan()
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api)
  const read = readingAutoBlock(api, `implementing ${FIRST_SLUG}`)
  // The kill switch names auto mode once, by its mode, never a second time by its block.
  const named: string[] = []
  api.onDevelop = async () => {
    const markers = [...(await modeMarkers(root)), ...(await operationMarkers(root, []))]
    named.push(...markers.map((marker) => marker.label))
  }
  await invokeAuto(implement)
  await api.waitForNoticeContaining("Makina auto mode finished")
  expect(named).toHaveLength(1)
  expect(read[0]).toMatchObject({ headline: "Auto mode is on", state: "working" })
  expect(read[0]?.actions.map((action) => action.kind)).toEqual(["stop"])
  // A stop of the mode interrupts no run, and the question before it says so.
  expect(read[0]?.actions[0]?.question).toContain("starts no further plan")
  await eventuallyShown("Auto mode needs you")
  expect((await autoBlock())?.sentence).toContain("still unfinished")
})

test("a stop of auto mode on the Now view ends the mode, which starts no further plan", async () => {
  await repository()
  await secondPlan(
    `---\nid: result\ntitle: Create result module\nworkstream: "0002"\nkind: task\ndepends_on: []\ngated: false\ntouches: [src/result.ts]\nstatus: todo\nmerged_as: ""\n---\n# Create result module\n`,
  )
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api)
  api.onDevelop = async () => {
    const [stop] = (await autoBlock())?.actions ?? []
    if (stop?.kind === "stop") {
      await requestNamedStop(root, stop.target ?? "", "dashboard")
      await eventuallyShown("Stopping")
    }
  }
  await invokeAuto(implement)
  const stopped = await api.waitForNoticeContaining("Makina auto mode stopped")
  expect(String(stopped.description)).toContain("it starts no further plan")
  await eventuallyShown(undefined)
  expect(noticeTexts(api)).not.toContain(`Makina auto mode: implementing ${SECOND_SLUG}.`)
})

test("a start makina refuses stays on the Now view with its cause and a new try", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api, false)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME} ${FIRST_SLUG}` },
    delivery: "steer",
  } as never)
  await api.waitForNoticeContaining("refused to start")
  const [block] = (await loadNowView(root, { work: undefined })).blocks
  expect(block).toMatchObject({ headline: "Start failed", state: "needs you" })
  expect(block?.sentence).toContain("is unavailable")
  const offered = block?.sections.flatMap((section) => {
    if (section.kind === "rows") {
      return []
    }
    return section.cards.flatMap((card) => card.actions)
  })
  expect(offered).toContainEqual(expect.objectContaining({ kind: "start", plan: FIRST_SLUG }))
})
