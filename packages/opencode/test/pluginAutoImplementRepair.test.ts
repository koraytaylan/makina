/**
 * Auto mode waiting through the automatic repair of a plan whose start the host refused as
 * repairable: the mode does not move on, or finish, while the plan's repair still holds it.
 */

import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { cp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { INTEGRATION_CHECKOUT_NAME } from "@makina/core/planFrontmatter.ts"
import type { RepairEnd } from "@makina/core/pluginContract.ts"
import { CommandSessions } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"

const pluginSelfRepair = await import("@makina/core/pluginSelfRepair.ts")

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

const FIRST_SLUG = "0001-result"
const SECOND_SLUG = "0002-second"
/** The id line of the fixture packet, which the reserved-id plan renames. */
const RESULT_PACKET_ID_LINE = /^id: result$/mu
/** How long the test lets a mode that does not wait finish before it checks the mode is still running. */
const REPAIR_SETTLE_WINDOW_MS = 300

const noticeTexts = (api: CommandSessions): string[] =>
  api.notices.map((notice) => String(notice.description))

test("auto mode waits through the automatic repair of a plan whose start was refused as repairable", async () => {
  await repository()
  // A task named with the reserved integration-checkout id is refused, and the refusal is repairable.
  await cp(join(root, `docs/plans/${FIRST_SLUG}`), join(root, `docs/plans/${SECOND_SLUG}`), {
    recursive: true,
  })
  const packetPath = join(root, `docs/plans/${SECOND_SLUG}/tasks/0101-result.md`)
  const packet = await readFile(packetPath, "utf8")
  await rm(packetPath)
  await writeFile(
    join(root, `docs/plans/${SECOND_SLUG}/tasks/0101-${INTEGRATION_CHECKOUT_NAME}.md`),
    packet.replace(RESULT_PACKET_ID_LINE, `id: ${INTEGRATION_CHECKOUT_NAME}`),
  )
  await commitAll(root, `chore: add ${SECOND_SLUG}`)
  const repair = Promise.withResolvers<RepairEnd>()
  const repairs = spyOn(pluginSelfRepair, "repairFailedRun").mockImplementation(
    () => repair.promise,
  )
  try {
    const api = new CommandSessions(() => root)
    const { command: implement } = await command(api)
    await implement.execute({
      [SESSION_ID_FIELD]: "parent",
      prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
      delivery: "steer",
    } as never)
    await api.waitForNoticeContaining(`could not start ${SECOND_SLUG}`)
    expect(repairs).toHaveBeenCalledTimes(1)
    // The plan is not finished while its automatic repair holds it: give a mode that ended
    // without waiting time to say so, then check it did not.
    await new Promise<void>((resolve) => setTimeout(resolve, REPAIR_SETTLE_WINDOW_MS))
    expect(noticeTexts(api).some((text) => text.includes("auto mode finished"))).toBe(false)
    repair.resolve({ kind: "yielded" })
    const finished = await api.waitForNoticeContaining("Makina auto mode finished")
    expect(String(finished.description)).toBe(
      `Makina auto mode finished: 2 plans attempted; these are still unfinished: ${SECOND_SLUG}.`,
    )
  } finally {
    repairs.mockRestore()
  }
})
