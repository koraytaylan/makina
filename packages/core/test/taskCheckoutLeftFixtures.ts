/** What the suites of a task checkout the host left as found share: the marked fixture run and what a person does to it. */
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint } from "../src/checkpoint.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { recoverFactoryRun } from "../src/recover.ts"
import { returnCommands } from "../src/taskCheckoutLeft.ts"
import { fixture, SLUG } from "./recoverFixture.ts"
import { required } from "./required.ts"

export type Fixture = Awaited<ReturnType<typeof fixture>>

/** The fixture's pending task, whose checkout the host left as found. */
export const TASK = "b"
export const TASK_BRANCH = `makina/${SLUG}/${TASK}`
export const STRAY_FILE = "stray-read-only-edit.txt"
export const REASON = "its reviewer changed it and the host could not restore the reviewed snapshot"

/** The commands a refusal names for returning a task checkout, and for returning a task branch whose checkout is gone. */
export const ROOT_COMMANDS = /\(from the repository root: (?<commands>.+?)\)/su
export const COMMANDS = /\(in that checkout: (?<commands>.+?)\)/su

/** A role session the host could not confirm stopped, which a mark may name. */
export const SESSION = "ses_unconfirmed"
export const SESSION_REASON = `the read-only architect consultation session ${SESSION} could not be confirmed stopped (it is still running)`

/** What a checkout the host left as found can still hold when the plan is run or recovered again. */
export const STRAY = "a stray file"
export const COMMITTED = "a commit past the one it was left at"
export const HELD = [STRAY, COMMITTED]

/** A saved run whose pending task's checkout is marked as left at its present commit. */
export async function markedCheckout(): Promise<Fixture & { head: string }> {
  const h = await fixture()
  const head = await revParse(h.taskPath, "HEAD")
  h.checkpoint.tasks[TASK].checkoutLeft = { head, reason: REASON }
  await saveCheckpoint(h.root, h.checkpoint)
  return { ...h, head }
}

/** Leave `held` of {@link HELD} in the marked checkout. */
export async function hold(h: Fixture, held: string): Promise<void> {
  await writeFile(join(h.taskPath, STRAY_FILE), "an edit a read-only role must not make\n")
  if (held === COMMITTED) {
    await commitAll(h.taskPath, "chore: commit what the reviewer left")
  }
}

/** The refusal of the marked checkout, whole. */
export function refusal(h: Fixture & { head: string }): string {
  return `refused: the host left the checkout ${h.taskPath} of ${TASK_BRANCH} as it found it and commits nothing in it: ${REASON}. Inspect what it holds, then return it to ${h.head}, dropping whatever ${TASK_BRANCH} holds past it (in that checkout: ${returnCommands(TASK_BRANCH, h.head)}) and run the plan again or retry the task; a clean checkout at that commit is used again`
}

/** The saved mark of the fixture's task. */
export async function savedMark(h: Fixture) {
  return (await loadCheckpoint(h.root, SLUG))?.tasks[TASK]?.checkoutLeft
}

/** The commands a refusal names for returning a checkout. */
export function namedCommands(text: string): string[] {
  return required(COMMANDS.exec(text)?.groups?.commands, "the commands the refusal names").split(
    ", then ",
  )
}

/** A recovered run whose task checkout is marked at its present commit and then left on another branch. */
export async function markedOnAnotherBranch() {
  const recovered = await fixture()
  await recoverFactoryRun(recovered.root, "4")
  const head = await revParse(recovered.taskPath, "HEAD")
  const checkpoint = required(
    await loadCheckpoint(recovered.root, SLUG),
    "the recovered checkpoint",
  )
  checkpoint.tasks[TASK].checkoutLeft = { head, reason: REASON }
  await saveCheckpoint(recovered.root, checkpoint)
  await gitOk(recovered.taskPath, ["switch", "-q", "-c", "elsewhere"])
  return { ...recovered, head }
}
