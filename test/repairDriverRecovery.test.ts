/** A host-driven repair's session recovery: a lost role spends no pass, and a stop, drift or failed finish still wins. */
import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import { SessionLostError } from "../src/sessionLostError.ts"
import { SessionNoReplyError } from "../src/sessionNoReplyError.ts"
import { SessionTransportError } from "../src/sessionTransportError.ts"
import { completeReport } from "./developerReport.ts"
import { scratchDirectories } from "./execution.ts"
import { seededRepairRepository } from "./repairHarness.ts"
import { repairDriverOver, repairSessionHarness } from "./repairSessionHarness.ts"

const scratch = scratchDirectories("makina-repair-recovery-")

function repository() {
  return seededRepairRepository(scratch)
}

/** Settings whose every repair and review pass is the only one. */
const ONE_PASS = { ...parseFactoryConfig(""), integrationReviewIterations: 1 }
const LOST_SESSIONS: readonly [string, Error][] = [
  ["lost its provider connection", new SessionTransportError("connection reset")],
  ["produced no assistant reply", new SessionNoReplyError("silent")],
  ["disappeared", new SessionLostError("deleted")],
]

test.each(LOST_SESSIONS)(
  "a host-driven role that %s keeps its pass, and the coordinator path spends it",
  async (label, loss) => {
    const { root } = await repository()
    const sessions = repairSessionHarness(root)
    sessions.setWorker(() => Promise.reject(loss))
    const { signal } = new AbortController()
    const driven = repairDriverOver(root, sessions, ONE_PASS, true)
    const restarted = await driven.advance("", signal)
    expect(restarted).toMatchObject({ stage: "architect", done: false })
    expect(restarted.evidence).toContain(`A repair architect role session ${label}`)
    const coordinated = repairDriverOver(root, sessions, ONE_PASS)
    const judged = await coordinated.advance("", signal)
    expect(judged).toMatchObject({ stage: "failed", done: true })
    expect(judged.evidence).toContain(`Role execution failed: ${loss.message}`)
  },
)

test("a reviewer lost after changing the repository is rejected, never reviewed afresh", async () => {
  const { root } = await repository()
  const sessions = repairSessionHarness(root)
  sessions.setWorker(async (role) => {
    if (role === "architect") {
      return completeReport("Repair complete")
    }
    await writeFile(join(root, "reviewer-edit.txt"), "edit\n")
    throw new SessionLostError("deleted")
  })
  const repair = repairDriverOver(root, sessions, parseFactoryConfig(""), true)
  const { signal } = new AbortController()
  expect(await repair.advance("", signal)).toMatchObject({ stage: "review" })
  expect(await repair.advance("", signal)).toMatchObject({ stage: "review", done: false })
  const rejected = await repair.advance("", signal)
  expect(rejected).toMatchObject({ stage: "architect", done: false })
  expect(rejected.evidence).toContain("Repository changed after repair")
})

test("a role lost to a stop is not restarted", async () => {
  const { root } = await repository()
  const sessions = repairSessionHarness(root)
  const controller = new AbortController()
  const stop = new Error("stop requested")
  sessions.setWorker(() => {
    controller.abort(stop)
    return Promise.reject(new SessionLostError("deleted"))
  })
  const repair = repairDriverOver(root, sessions, parseFactoryConfig(""), true)
  await expect(repair.advance("", controller.signal)).rejects.toBe(stop)
  expect(sessions.create).toHaveBeenCalledTimes(1)
})

test("a lost role whose finish cannot be confirmed fails the repair rather than restarting", async () => {
  const { root } = await repository()
  const sessions = repairSessionHarness(root)
  sessions.setWorker(() => Promise.reject(new SessionLostError("deleted")))
  sessions.interrupt.mockImplementation(() => Promise.reject(new Error("host unavailable")))
  const repair = repairDriverOver(root, sessions, parseFactoryConfig(""), true)
  const failed = await repair.advance("", new AbortController().signal)
  expect(failed).toMatchObject({ stage: "failed", done: true })
  expect(failed.evidence).toContain("Role cleanup could not be confirmed")
  expect(sessions.create).toHaveBeenCalledTimes(1)
})
